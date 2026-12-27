import { receiveBotHostResult } from "./bot-runtime/host-rpc.ts";
import {
  DuelCommandValidationError,
  parseDuelCommand,
  type DuelCommand,
} from "../duel/contracts/duel-command.ts";
import type { DuelWorkerEvent } from "../duel/contracts/duel-worker-event.ts";
import {
  isPackedBattleRuntimeEnvelope,
  parsePackedInitializeWireCommand,
} from "../ports/battle-runtime-unpack.ts";
import { toDuelError, type DuelWorkerRuntime } from "./DuelWorkerRuntime.ts";
import { routineLogError } from "./duel-errors.ts";
import {
  safeWorkerLogger,
  workerLog,
  type WorkerLogger,
} from "./diagnostics/worker-log.ts";

export interface DuelWorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: DuelWorkerEvent): void;
}

export type DuelWorkerDetachObserver = (failure: unknown | null) => void;
export type DuelWorkerBoundaryFailureObserver = (failure: unknown) => void;

export function attachDuelWorker(
  scope: DuelWorkerScope,
  runtime: DuelWorkerRuntime,
  logger: WorkerLogger = workerLog,
  onDetach?: DuelWorkerDetachObserver,
  onBoundaryFailure?: DuelWorkerBoundaryFailureObserver,
): () => unknown | null {
  if (scope.onmessage !== null) {
    throw new Error("Duel Worker scope already has a message handler");
  }

  logger = safeWorkerLogger(logger);
  let disposed = false;
  let replacementReported = false;
  const handler = (event: MessageEvent<unknown>): void => {
    if (receiveBotHostResult(event.data)) return;
    let command: DuelCommand;
    try {
      const packed = parsePackedInitializeWireCommand(event.data);
      if (packed !== null) {
        command = packed as unknown as DuelCommand;
      } else if (
        typeof event.data === "object" &&
        event.data !== null &&
        !Array.isArray(event.data) &&
        (event.data as { type?: unknown; runtime?: unknown }).type ===
          "initialize" &&
        isPackedBattleRuntimeEnvelope(
          (event.data as { runtime?: unknown }).runtime,
        )
      ) {
        throw new DuelCommandValidationError("BATTLE_RUNTIME_INVALID");
      } else {
        command = parseDuelCommand(event.data);
      }
    } catch (error) {
      const normalized =
        error instanceof Error && error.message === "BATTLE_RUNTIME_INVALID"
          ? new DuelCommandValidationError("BATTLE_RUNTIME_INVALID")
          : error;
      logger.warn({ event: "duel.worker.command.rejected", err: normalized });
      post({ type: "error", error: toDuelError(normalized) });
      return;
    }
    logger.debug({
      event: "duel.worker.command.received",
      commandType: command.type,
    });
    if (command.type === "dispose") {
      const error = detach();
      if (error === null) {
        logger.info({
          event: "duel.worker.command.completed",
          commandType: command.type,
        });
      } else {
        logger.error({
          event: "duel.worker.command.failed",
          commandType: command.type,
          err: error,
        });
      }
      return;
    }
    void runtime
      .handle(command, post, (error, context) => {
        logger.error({
          event: "duel.worker.command.failed",
          commandType: context.commandType,
          code: context.code,
          runtimeId: context.runtimeId,
          ...(context.traceMetadata === undefined
            ? {}
            : { traceMetadata: context.traceMetadata }),
          ...(context.traceTail === undefined
            ? {}
            : { traceTail: context.traceTail }),
          err: routineLogError(error),
        });
      })
      .then((messages) => {
        if (messages.length === 0) {
          logger.debug({
            event: "duel.worker.command.skipped",
            commandType: command.type,
            reason: "runtime_invalidated",
          });
        }
        for (const message of messages) post(message);
        if (messages.length > 0) {
          const result = messages.find(({ type }) => type === "result");
          logger.info({
            event: "duel.worker.command.completed",
            commandType: command.type,
            eventTypes: messages.map(({ type }) => type),
            ...(result?.type === "result"
              ? { resultType: result.result.type }
              : {}),
          });
        }
        reportReplacementRequired();
      })
      .catch((error: unknown) => {
        logger.error({
          event: "duel.worker.command.failed",
          commandType: command.type,
          err: routineLogError(error),
        });
        post({ type: "error", error: toDuelError(error) });
        reportReplacementRequired();
      });
  };
  function reportReplacementRequired(): void {
    if (!runtime.replacementRequired || replacementReported) return;
    replacementReported = true;
    const trace = runtime.diagnosticTrace();
    if (trace !== null) post({ type: "diagnostics", trace });
    post({ type: "disposed", clean: false });
    try {
      onBoundaryFailure?.(
        new Error("Duel Worker cleanup was uncertain and requires replacement"),
      );
    } catch (error) {
      logger.error({
        event: "duel.worker.boundary.observer.failed",
        err: error,
      });
    }
  }

  function post(message: DuelWorkerEvent): void {
    if (disposed || scope.onmessage !== handler) {
      logger.debug({
        event: "duel.worker.event.skipped",
        eventType: message.type,
        reason: disposed ? "attachment_disposed" : "handler_replaced",
      });
      return;
    }
    try {
      scope.postMessage(message);
      logger.debug({
        event: "duel.worker.event.dispatched",
        eventType: message.type,
      });
    } catch (error) {
      logger.error({
        event: "duel.worker.event.failed",
        eventType: message.type,
        err: error,
      });
      try {
        onBoundaryFailure?.(error);
      } catch (observerError) {
        logger.error({
          event: "duel.worker.boundary.observer.failed",
          err: new AggregateError(
            [error, observerError],
            "Worker event dispatch and failure observation both failed",
          ),
        });
      }
    }
  }
  function detach(): unknown | null {
    if (disposed) return null;
    disposed = true;
    const ownedHandler = scope.onmessage === handler;
    if (ownedHandler) scope.onmessage = null;
    let failure: unknown | null = null;
    try {
      runtime.dispose();
    } catch (error) {
      failure = error;
      logger.error({ event: "duel.worker.detach.failed", err: error });
    }
    logger.info({
      event: "duel.worker.detached",
      ownedHandler,
    });
    try {
      onDetach?.(failure);
    } catch (error) {
      logger.error({ event: "duel.worker.detach.observer.failed", err: error });
      failure =
        failure === null
          ? error
          : new AggregateError(
              [failure, error],
              "Runtime cleanup and detach observation both failed",
            );
    }
    return failure;
  }
  scope.onmessage = handler;

  return detach;
}

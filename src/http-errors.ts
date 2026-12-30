/**
 * The one place that turns an error into an HTTP answer, for every router on both listeners.
 * Routers throw; only errors listed here are told to the client. Anything else is a fault of ours:
 * it is logged and answered with a 500 that says nothing about it.
 */
import type { ErrorRequestHandler } from "express";
import {
  AutonomyError,
  EnvironmentError,
  ExecutionFailure,
  ProfileError,
  RegistryError,
  RequirementError,
} from "@overlord/core/domain";
import { GitHubAppApiError } from "@overlord/github";
import { z } from "zod";
import { SourceError } from "./skill-sources.js";

interface HttpError {
  status: number;
  body: { error: string; code?: string; issues?: z.core.$ZodIssue[] };
}

const ENVIRONMENT_STATUS: Record<EnvironmentError["code"], number> = {
  not_found: 404,
  conflict: 409,
  policy_denied: 422,
  unsupported_capability: 422,
  infrastructure: 503,
};

/** The answer for an error the client may be told about; undefined for any other. */
function knownError(error: unknown): HttpError | undefined {
  if (!(error instanceof Error)) return undefined;
  const answer = (status: number) => ({ status, body: { error: error.message } });
  if (error instanceof EnvironmentError)
    return {
      status: ENVIRONMENT_STATUS[error.code],
      body: { error: error.message, code: error.code },
    };
  if (error instanceof z.ZodError) {
    const message = error.issues
      .map(({ path, message }) => (path.length ? `${path.join(".")}: ${message}` : message))
      .join("; ");
    return { status: 422, body: { error: message, issues: error.issues } };
  }
  if (error instanceof RequirementError)
    return answer(error.code === "unknown_requirement" ? 404 : 422);
  if (error instanceof RegistryError)
    return answer(error.code === "invalid_transition" || error.code === "in_use" ? 409 : 422);
  if (error instanceof ProfileError || error instanceof AutonomyError) return answer(422);
  if (error instanceof SourceError) return answer(error.code === "invalid_source" ? 422 : 502);
  if (error instanceof GitHubAppApiError) return answer(502);
  if (
    error instanceof ExecutionFailure &&
    (error.failureClass === "policy_denied" || error.failureClass === "unsupported_capability")
  )
    return answer(422);
  // Express and its body parsers say which of their errors describe the request (bad JSON, too large).
  const { status, expose } = error as { status?: number; expose?: boolean };
  if (status && status >= 400 && status < 500 && (expose || error instanceof URIError))
    return answer(status);
  return undefined;
}

export const httpErrors: ErrorRequestHandler = (error: unknown, request, response, next) => {
  const known = knownError(error);
  const status = known?.status ?? 500;
  if (status >= 500)
    console.error(
      `HTTP ${status} on ${request.method} ${request.path}:`,
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
  // A stream already under way can only be cut.
  if (response.headersSent) next(error);
  else response.status(status).json(known?.body ?? { error: "Internal server error" });
};

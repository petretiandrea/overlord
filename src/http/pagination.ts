import {
  ATTENTION_WORK_STATUSES,
  CLOSED_WORK_STATUSES,
  OPEN_WORK_STATUSES,
} from "@overlord/core/domain";
import type { Page, PageRequest } from "@overlord/core/application";
import { EnvironmentError, type Work } from "@overlord/core/domain";
import type { Response } from "express";

export const DEFAULT_PAGE = 100;
export const MAX_PAGE = 500;
/** Carries the `cursor` of the following page; absent on the last one. */
export const CURSOR_HEADER = "X-Next-Cursor";

type Query = Record<string, unknown>;

/** `?limit=&cursor=` of a list endpoint. */
export function pageRequest({ limit, cursor }: Query): PageRequest {
  const number = (value: unknown, name: string, max: number) => {
    const parsed = Number(value);
    if (typeof value !== "string" || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > max)
      throw new EnvironmentError("policy_denied", `Invalid ${name}`);
    return parsed;
  };
  return {
    limit: limit === undefined ? DEFAULT_PAGE : number(limit, "limit", MAX_PAGE),
    ...(cursor === undefined ? {} : { before: number(cursor, "cursor", Number.MAX_SAFE_INTEGER) }),
  };
}

/** `?state=open|closed` of a list of Works: closed means completed or canceled. */
export function workStatuses({ state }: Query): Work["status"][] | undefined {
  if (state === undefined) return undefined;
  if (state === "closed") return [...CLOSED_WORK_STATUSES];
  if (state === "open") return [...OPEN_WORK_STATUSES, ...ATTENTION_WORK_STATUSES];
  throw new EnvironmentError("policy_denied", "Invalid state");
}

/** The body keeps its shape; the cursor travels in a header. */
export function sendPage(response: Response, { next }: Page<unknown>, body: unknown): void {
  if (next !== null) response.set(CURSOR_HEADER, String(next));
  response.json(body);
}

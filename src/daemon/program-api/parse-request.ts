import type { ProgramErrorCode, ProgramFailure, ProgramRequest } from '../../protocol/program-api';

const API_VERSION = 1;

export type Parsed = { ok: true; request: ProgramRequest } | { ok: false; failure: ProgramFailure };

export const failure = (error: ProgramErrorCode, message: string): ProgramFailure => ({ ok: false, error, message });

const refuse = (error: ProgramErrorCode, message: string): Parsed => ({ ok: false, failure: failure(error, message) });

const READ_LIMIT = 200;

const FIELDS = {
  send: { required: ['session', 'text'], optional: [] },
  start: { required: ['cwd', 'text'], optional: ['provider', 'model', 'effort', 'mode'] },
  list: { required: [], optional: [] },
  close: { required: ['session'], optional: [] },
  watch: { required: [], optional: ['session'] },
  read: { required: ['session'], optional: ['limit'] },
  models: { required: [], optional: ['provider'] },
  usage: { required: [], optional: ['provider'] },
} satisfies Record<ProgramRequest['do'], { required: string[]; optional: string[] }>;

/** UI frames carry `f`. Anything else on a new connection is a script, so its mistakes get an answer too. */
export function isProgramLine(line: string): boolean {
  try {
    const v: unknown = JSON.parse(line);
    return typeof v !== 'object' || v === null || !('f' in v);
  } catch { return true; }
}

export function parseRequest(line: string, token: string): Parsed {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return refuse('bad-request', 'Not valid JSON.'); }
  if (typeof raw !== 'object' || raw === null) { return refuse('bad-request', 'A request is a JSON object.'); }
  const r = raw as Record<string, unknown>;
  if (r.token !== token) { return refuse('bad-token', 'Wrong token. Read it again from daemon.json.'); }
  if (r.api !== API_VERSION) { return refuse('unsupported-version', `This Marcode speaks api ${API_VERSION}.`); }
  if (typeof r.do !== 'string' || !Object.hasOwn(FIELDS, r.do)) {
    return refuse('bad-request', `"do" must be one of ${Object.keys(FIELDS).join(', ')}.`);
  }
  const verb = r.do as ProgramRequest['do'];
  const fields: { required: string[]; optional: string[] } = FIELDS[verb];
  const request: Record<string, string | number> = { do: verb };
  for (const name of [...fields.required, ...fields.optional]) {
    const value = r[name];
    if (value === undefined && fields.optional.includes(name)) { continue; }
    if (name === 'limit') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > READ_LIMIT) {
        return refuse('bad-request', `"limit" must be a whole number from 1 to ${READ_LIMIT}.`);
      }
      request[name] = value;
      continue;
    }
    if (typeof value !== 'string' || value.trim() === '') {
      return refuse('bad-request', `"${name}" must be a non-empty string.`);
    }
    request[name] = value;
  }
  if (verb === 'start' && request.mode === 'bypass') {
    return refuse('bad-request', 'A script cannot start a session in bypass mode.');
  }
  return { ok: true, request: request as unknown as ProgramRequest };
}

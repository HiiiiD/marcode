const ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

/** An id from another device that becomes part of a path here. */
export const isSafeId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);

/** A name that is encoded before it becomes one path segment, which leaves only these two dangerous. */
export const isSafeName = (v: unknown): v is string => typeof v === 'string' && v !== '' && v !== '.' && v !== '..' && v.length <= 200;

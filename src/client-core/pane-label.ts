import { TITLE_MAX } from '../shared/title-max';

// Mirrors `SessionManager.defaultName()`: `<providerId>-` plus eight of [a-z0-9].
const GENERATED_SUFFIX = /^[a-z0-9]{8}$/;

export function isGeneratedName(s: { name: string; providerId: string }): boolean {
  const prefix = `${s.providerId}-`;
  return s.name.startsWith(prefix) && GENERATED_SUFFIX.test(s.name.slice(prefix.length));
}

/** What a pane is called: a name the user chose, else the task's title, else the generated name. */
export function paneLabel(s: { name: string; title: string; providerId: string }): string {
  if (!isGeneratedName(s) || s.title === '' || s.title === 'Untitled') { return s.name; }
  return s.title.length >= TITLE_MAX ? `${s.title}…` : s.title;
}

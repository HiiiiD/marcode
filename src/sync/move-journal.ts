import type { SessionState } from '../protocol/messages';
import type { CodeInfo } from './move-records';

/** A session this machine handed over, from its answer until somebody's claim settles whose it is. Read-only here meanwhile. */
export interface Hold {
  sessionId: string; requestId: string;
  /** The device it was handed to. */
  to: string;
  /** The owner record it was handed over under: taking it back is a claim against exactly this one. */
  epoch: number;
  at: number;
  /** Handed off from here, as opposed to fetched by the other device. */
  offer?: true;
  code?: CodeInfo & { root: string };
}

/** Everything landing code changed in a repository, so it can be taken back: written down before each change, not after. */
export interface Landing {
  mainRoot: string; root: string; ref: string; head: string;
  branch?: string;
  created?: true;
  /** The branch was here, behind; this is where it was. */
  movedFrom?: string;
}

/** The checkout a session left, updated with what came back. The folder is the user's own: undoing this never deletes it. */
export interface InPlace {
  kind: 'in-place'; root: string;
  /** The branch's name here; none for a detached checkout. */
  branch?: string;
  /** `index` is the tree of what was staged. */
  from: { head: string; tree: string; index: string };
  to: { head: string; tree: string };
  /** The hidden ref `from` is saved under. */
  kept: string;
}

/** A session on its way here. Whatever stage a crash left it in, the next start finishes it or takes it back. */
export interface Arrival {
  sessionId: string;
  /** The workspace whose host is doing it, and picks it up again. */
  workspace: string;
  from: string; requestId: string;
  /** `landing`: files may be there, nothing is claimed. `claiming`: the claim may have been made. The rest: it was won. */
  stage: 'landing' | 'claiming' | 'claimed' | 'adopted' | 'prompted';
  expect: number; baseRev: number;
  /** Where the session will run. */
  root: string;
  undo?: Landing | InPlace;
  blobId?: string;
  prompt?: string;
  offer?: true;
  /** The other device gave it up whole, with its code if there was any: what was made for it there may go. */
  released?: { code?: { head: string; tree: string } };
  /** The session as the other device last described it, from when the claim is made: afterwards it may be listed nowhere. */
  row?: SessionState;
  notes: string[];
}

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
  undo?: Landing;
  blobId?: string;
  prompt?: string;
  offer?: true;
  notes: string[];
}

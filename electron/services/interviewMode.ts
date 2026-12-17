// electron/services/interviewMode.ts
// Which mode an interview runs in.
//
// General's policy never receives the resume or the job description, so an upload looked
// successful but changed no answer. "Looking for work" is the interview mode written for any
// role; "Technical Interview" treats each turn as a coding problem first. Pure, so the rules
// can be tested alone.

import type { ModeTemplateType } from './ModesManager';

interface ModeChoice {
  id: string;
  templateType: ModeTemplateType;
  isBuiltin: boolean;
  isActive: boolean;
}

/** "Looking for work": the built-in one, or the user's own copy when there is no other. */
export function builtinInterviewMode<T extends ModeChoice>(modes: T[]): T | null {
  const interview = modes.filter(mode => mode.templateType === 'looking-for-work');
  return interview.find(mode => mode.isBuiltin) ?? interview[0] ?? null;
}

/** The interview mode in use: the active one if it is for interviews, else the built-in one. */
export function currentInterviewMode<T extends ModeChoice>(modes: T[]): T | null {
  const active = modes.find(mode => mode.isActive);
  return active && ['looking-for-work', 'technical-interview'].includes(active.templateType)
    ? active
    : builtinInterviewMode(modes);
}

/**
 * The id to activate after a resume or job description was added, or null to leave the
 * current mode alone: the user picked something other than the default, or a live meeting
 * would change sources.
 */
export function interviewModeToActivate(modes: ModeChoice[], inMeeting: boolean): string | null {
  const active = modes.find(mode => mode.isActive);
  const onDefault = !active || (active.isBuiltin && active.templateType === 'general');
  if (inMeeting || !onDefault) return null;
  return builtinInterviewMode(modes)?.id ?? null;
}

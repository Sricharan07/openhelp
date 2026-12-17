// electron/services/interviewMaterials.ts
// What the user has added for this interview: the resume, the job description and the
// documents of the interview mode. The home screen asks for what is missing, and
// "Next interview" (interview:next in ipcHandlers.ts) removes what is listed here.

import { currentInterviewMode } from './interviewMode';
import type { ModesManager } from './ModesManager';

export interface InterviewMaterials {
  /** The mode that holds the documents. */
  modeId: string | null;
  /** Whose resume it is, '' when the file did not say, null when there is none. */
  resume: string | null;
  /** The job, in the same way. */
  job: string | null;
  documents: { id: string; fileName: string }[];
}

/** `profile` is KnowledgeOrchestrator.getProfileData(). */
export function readInterviewMaterials(
  profile: { activeResume?: any; activeJD?: any } | null,
  modes: Pick<ModesManager, 'getModes' | 'getReferenceFiles'>,
): InterviewMaterials {
  const mode = currentInterviewMode(modes.getModes());
  const { activeResume: resume, activeJD: job } = profile ?? {};
  return {
    modeId: mode?.id ?? null,
    resume: resume ? String(resume.identity?.name ?? '').trim() : null,
    job: job ? [job.title, job.company].map(part => String(part ?? '').trim()).filter(Boolean).join(', ') : null,
    documents: mode ? modes.getReferenceFiles(mode.id).map(({ id, fileName }) => ({ id, fileName })) : [],
  };
}

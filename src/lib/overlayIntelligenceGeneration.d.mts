export function shouldAcceptIntelligenceIpc(params: {
  eventIntent: string;
  activeStreamIntent: string | null;
  hasActiveOpenStream: boolean;
}): boolean;

export function shouldAcceptOwnedActionIpc(params: {
  requestId: number | null | undefined;
  activeRequestId?: number;
  pendingReservation: boolean;
  invalidatedThrough: number;
  manualChatActive: boolean;
}): boolean;

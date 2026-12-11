export function captureSessionRequest(
  windowEpochRef: { current: number },
  sessionIdRef: { current: string | undefined }
) {
  const reqEpoch = windowEpochRef.current;
  const sessionId = sessionIdRef.current;
  return {
    sessionId,
    isCurrent(transitionedSessionId = sessionId) {
      return reqEpoch === windowEpochRef.current &&
        (sessionIdRef.current === sessionId || sessionIdRef.current === transitionedSessionId);
    }
  };
}

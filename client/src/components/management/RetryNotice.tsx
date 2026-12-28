const messages = {
  unknown: "재확인 요청의 결과를 확인하지 못했습니다. 재확인 ID로 작업 조회를 해 주세요. 요청은 자동으로 재전송되지 않습니다.",
  rejected: "재확인 요청이 거부되었습니다. 원작업의 후속 점검에서 선택한 기기를 다시 대조해 주세요.",
  started: "서버에 정기 보고 대기 작업이 생성되었습니다. 기기의 정기 보고 수신은 보장되지 않습니다.",
};

export function RetryNotice({ parentId, operationId, kind }: {
  parentId: string;
  operationId: string;
  kind: "unknown" | "rejected" | "started";
}) {
  return (
    <div className="rm-watch-retry" data-testid="batch-retry-notice" role="status">
      <p>{messages[kind]}</p>
      <dl>
        <dt>원작업 ID</dt>
        <dd>{parentId}</dd>
        <dt>재확인 작업 ID</dt>
        <dd>{operationId}</dd>
      </dl>
    </div>
  );
}

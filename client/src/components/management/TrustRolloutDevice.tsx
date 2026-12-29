import { useImeForm } from "./useImeForm.ts";

const DEVICE_PATTERN = "[A-Za-z0-9_\\-]{1,64}";
const DEVICE_ID = new RegExp(`^${DEVICE_PATTERN}$`);

export function TrustRolloutDevice({ draft, device, disabled, onChange, onSearch }: {
  draft: string;
  device: string | undefined;
  disabled: boolean;
  onChange: (value: string) => void;
  onSearch: (device: string) => void;
}) {
  const imeForm = useImeForm();

  return (
    <>
      <form className="mgmt-trust-rollout__search" {...imeForm} onSubmit={event => {
        event.preventDefault();
        if (!disabled && DEVICE_ID.test(draft)) onSearch(draft);
      }}>
        <label>기기 ID
          <input data-testid="trust-rollout-device" type="text" value={draft} required
            pattern={DEVICE_PATTERN} title="영문, 숫자, 밑줄, 하이픈으로 1~64자를 입력하세요."
            autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={disabled}
            onChange={event => onChange(event.target.value)} />
        </label>
        <button type="submit" className="org-button" data-testid="trust-rollout-search" disabled={disabled}>
          검색
        </button>
      </form>
      {device !== undefined && <p>검색한 기기 ID <bdi className="mgmt-trust-rollout__id">{device}</bdi></p>}
    </>
  );
}

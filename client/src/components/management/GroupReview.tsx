import { useId } from "react";
import type { GroupImpactPage } from "./contracts.ts";
import { groupReview } from "./groupReview.ts";
import { groupReviewLabels } from "./groupReviewLabels.ts";
import "./groupReview.css";

type Props = {
  readonly page: GroupImpactPage;
  readonly includeTeamShares: boolean;
  readonly onJump: (id: string) => void;
};

export function GroupReview({ page, includeTeamShares, onJump }: Props) {
  const headingId = useId();

  return (
    <section className="rm-group-review" data-testid="group-review" aria-labelledby={headingId}>
      <h3 id={headingId}>그룹 변경 전후 대조</h3>
      <p>기기 한 대가 여러 조건에 해당할 수 있습니다. 설정 수가 같아도 설정 주체는 다를 수 있습니다.</p>
      {groupReview(page, includeTeamShares).map(({ key, ids }) => {
        const label = `${groupReviewLabels[key]} ${ids.length}대`;
        const testId = `group-review-${key}`;

        if (ids.length === 0) {
          return <p key={key} data-testid={testId}>{label}</p>;
        }

        return (
          <details key={key} data-testid={testId}>
            <summary>{label}</summary>
            <ul>
              {ids.map(id => (
                <li key={id}>
                  <button type="button" onClick={() => onJump(id)}><bdi>{id}</bdi></button>
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </section>
  );
}

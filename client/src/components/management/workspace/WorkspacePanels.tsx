import { useId } from "react";
import type { createWorkspaceAccess } from "../../../../management/workspace/access.ts";
import { ReportControls, ReportProvider } from "../organizationReportControl/ReportControls.tsx";
import { RoleProvider } from "../roleWithdrawal/RoleControls.tsx";
import { DevicePanel, DeviceProvider } from "../scopedDevices/DevicePanel.tsx";
import { TeamPanel, TeamProvider } from "../teams/TeamPanel.tsx";
import { VaultPolicyPanel } from "./VaultPolicyPanel.tsx";

type WorkspaceData = Awaited<ReturnType<ReturnType<typeof createWorkspaceAccess>["open"]>>;

export function WorkspacePanels({ data }: { data: WorkspaceData }) {
  const id = useId();
  const deviceTarget = `${id}-devices`;
  const teamTarget = `${id}-teams`;
  const vaultTarget = `${id}-vault-policy`;
  const { session, duty, teams, devices, end } = data;

  if (duty === "roster" && teams) {
    return <div className="org-workspace__panels">
      <TeamProvider transport={teams}><TeamPanel session={session} /></TeamProvider>
    </div>;
  }
  if (duty === "devices" && devices) {
    return <div className="org-workspace__panels">
      <DeviceProvider transport={devices}><DevicePanel session={session} /></DeviceProvider>
    </div>;
  }
  if (duty !== "admin" || !teams || !devices) return null;

  return <>
    <nav className="org-workspace__jumps" aria-label="업무 바로가기">
      <a href={`#${deviceTarget}`}>담당 기기</a>
      <a href={`#${teamTarget}`}>팀 구성원</a>
      <a href={`#${vaultTarget}`}>보관함 정책</a>
    </nav>
    <div className="org-workspace__panels">
      <div id={deviceTarget} tabIndex={-1}>
        <DeviceProvider transport={devices} reportControls={ReportControls}>
          <ReportProvider session={session} onEnded={end}>
            <DevicePanel session={session} />
          </ReportProvider>
        </DeviceProvider>
      </div>
      <div id={teamTarget} tabIndex={-1}>
        <RoleProvider session={session} onEnded={end}>
          <TeamProvider transport={teams}>
            <TeamPanel session={session} />
          </TeamProvider>
        </RoleProvider>
      </div>
      <div id={vaultTarget} tabIndex={-1}>
        <VaultPolicyPanel session={session} onEnded={end} />
      </div>
    </div>
  </>;
}

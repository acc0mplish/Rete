import { createRoot } from "react-dom/client"
import { LiveOrganizationWorkspace } from "./components/management/workspace/LiveOrganizationWorkspace.tsx"
import "../management/page.css"
import "../management/portal.css"
import "./components/management/shell.css"

const root = createRoot(document.querySelector("#root"))
window.queries = []

const revision = "a".repeat(64)
const org = { id: "org1", label: "테스트 조직" }
const noop = () => {}

const inventory = {
  async listClients(query, { scopeRevision, signal }) {
    if (scopeRevision !== revision) throw Error("bad scope")
    window.queries.push(query)

    const start = query.cursor ? 50 : 0
    const total = query.q ? 1 : 51
    if (query.q === "slow") {
      await new Promise((resolve) => setTimeout(resolve, 600))
    }

    const items = Array.from(
      { length: Math.min(50, total - start) },
      (_, index) => {
        const number = start + index + 1
        return {
          id: "pc" + number,
          name: query.q || "서울 기기 " + number,
          site: { id: "s1", label: "서울 본사" },
          group: null,
          os: "macos",
          version: "0.5.7",
          reportState: number === 50 ? "delayed" : "normal",
          lastReportAt: null,
          reportSuspended: query.q === "paused",
        }
      },
    )

    return {
      ok: true,
      data: {
        total,
        items,
        counts: {
          normal: query.q ? 1 : 50,
          delayed: query.q ? 0 : 1,
          "long-unreported": 0,
          "never-reported": 0,
          pending: 0,
        },
        asOf: new Date().toISOString(),
        scopeRevision: query.q === "denied" ? "b".repeat(64) : revision,
        nextCursor: query.q
          ? null
          : query.cursor && !window.loop
            ? null
            : "opaque-one",
      },
    }
  },
  async getDevice() {
    return { ok: false, error: { status: 404 } }
  },
}

window.draw = (role = "viewer") => {
  root.render(
    <LiveOrganizationWorkspace
      liveSession={{
        kind: "ready",
        data: {
          organization: org,
          principal: { id: role, label: "로컬 담당자", role },
          permissions: { clients: true, organization: role === "admin" },
          scopeRevision: revision,
          scope: { sites: [{ id: "s1", label: "서울 본사" }], groups: [], os: [] },
          syncedAt: new Date().toISOString(),
        },
      }}
      inventory={inventory}
      onLogout={noop}
      onRefresh={noop}
      onSignIn={noop}
    />,
  )
}

window.draw()

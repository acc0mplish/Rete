import { useMemo, useSyncExternalStore } from "react";
import { BrowserFileDrop, BrowserFileDropQueue } from "./BrowserFileDrop";
import { hasSessionFileDropScope, sessionFileDropSource, type SessionFileDropBinding } from "../lib/session-file-drop";
import type { RemoteSession } from "../lib/session";
import { useLang } from "../lib/i18n";
import { store } from "../lib/store";
import "./management/klic.css";
import "./sessionFileDrop.css";

export default function SessionFileDrop({ session, binding }: {
  session: RemoteSession;
  binding: SessionFileDropBinding;
}) {
  const lang = useLang();
  const queue = useMemo(() => new BrowserFileDropQueue(sessionFileDropSource(session, binding, store, document)),
    [session, binding]);
  const { source } = queue;
  const access = useSyncExternalStore(source.subscribe, source.snapshot);
  if (!hasSessionFileDropScope(access)) return null;
  return <div className="rete-ms session-file-drop"><BrowserFileDrop queue={queue} lang={lang} /></div>;
}

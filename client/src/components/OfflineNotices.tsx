import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { loadNoticeText } from "../lib/notice-load";
import "./offlineNotices.css";

const noticeHeading = "패키지 구성 및 고지";

function parseNotices(html: string): ReactNode[] {
  // Parse the response in inert template contents so resource elements cannot load.
  const document = new DOMParser().parseFromString("", "text/html");
  const template = document.createElement("template");
  template.innerHTML = html;

  const blocks = Array.from(template.content.children);
  const hasNotice = blocks.some((block) => block.localName === "pre" && block.textContent?.trim());
  if (
    !blocks.some((block) => block.localName === "h1" && block.textContent === noticeHeading) ||
    !hasNotice
  ) {
    throw new Error("Package notices unavailable");
  }

  // Only React-created elements and text leave the template. Source URLs stay text.
  return blocks.map((block, key) => {
    const text = block.textContent;
    switch (block.localName) {
      case "h1":
        return <h2 key={key}>{text}</h2>;
      case "h2":
        return <h3 key={key}>{text}</h3>;
      case "h3":
        return <h4 key={key}>{text}</h4>;
      case "p":
        return (
          <p key={key} style={{ overflowWrap: "anywhere" }}>
            {Array.from(block.childNodes, (node, index) =>
              node.nodeName === "BR" ? <br key={index} /> : node.textContent,
            )}
          </p>
        );
      case "ul":
        return (
          <ul key={key}>
            {Array.from(block.children, (item, index) =>
              item.localName === "li" ? <li key={index}>{item.textContent}</li> : null,
            )}
          </ul>
        );
      case "pre":
        return <pre key={key} className="about-license" tabIndex={0}>{text}</pre>;
      default:
        return null;
    }
  });
}

function NoticeContent({ lang }: { lang: "ko" | "en" }) {
  const [state, setState] = useState<ReactNode[] | "loading" | "unavailable">("loading");
  const activeRequest = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    if (activeRequest.current) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    setState("loading");

    try {
      const html = await loadNoticeText(controller.signal);
      if (!controller.signal.aborted) setState(parseNotices(html));
    } catch {
      if (!controller.signal.aborted) setState("unavailable");
    } finally {
      if (activeRequest.current === controller) activeRequest.current = null;
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [load]);

  const loading = lang === "ko" ? "패키지 고지 불러오는 중…" : "Loading package notices…";
  const unavailable = lang === "ko"
    ? "이 빌드에서는 패키지 고지를 볼 수 없습니다."
    : "Package notices are unavailable in this build.";

  return (
    <>
      <div role="status">{state === "loading" ? loading : state === "unavailable" ? unavailable : null}</div>
      {state === "unavailable" && (
        <button type="button" onClick={() => void load()}>
          {lang === "ko" ? "다시 시도" : "Retry"}
        </button>
      )}
      {Array.isArray(state) && <div lang="ko">{state}</div>}
    </>
  );
}

export function OfflineNotices({ lang }: { lang: "ko" | "en" }) {
  const [open, setOpen] = useState(false);

  return (
    <details className="offline-notices" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{lang === "ko" ? noticeHeading : "Package contents and notices"}</summary>
      {open && <NoticeContent lang={lang} />}
    </details>
  );
}

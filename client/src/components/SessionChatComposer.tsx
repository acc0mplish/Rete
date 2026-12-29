import { Fragment, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { ChatComposer } from "./ChatComposer";
import type { SessionChatComposeProps } from "./SessionChat";
import { localToolPreferences } from "../lib/local-tool-preferences";
import { localToolAvailable } from "../modules/local-tools";

type Props = {
  renderDraft(compose?: (props: SessionChatComposeProps) => ReactNode): ReactNode;
};

export default function SessionChatComposer(props: Props) {
  return localToolAvailable("ui.snippets")
    ? <ConsentScopedComposer {...props} />
    : props.renderDraft();
}

function ConsentScopedComposer({ renderDraft }: Props) {
  const preferences = localToolPreferences();
  const generation = useSyncExternalStore(preferences.subscribe, preferences.snippetPanelKey, () => null);
  return (
    <Fragment key={generation ?? "plain"}>
      {renderDraft(generation === null ? undefined : props => {
        const ifAllowed = (action: () => void) => {
          if (preferences.snippetAccessAllowed(generation)) action();
          else preferences.refresh();
        };
        return <>
          <ChatComposer channelId={String(generation)} value={props.value}
            onChange={value => ifAllowed(() => props.onChange(value))} />
          <button type="button" disabled={!props.canSend} onClick={() => ifAllowed(props.onSend)}>
            {props.sendLabel}
          </button>
        </>;
      })}
    </Fragment>
  );
}

# PRD-684 mobile shortcut target

The coordinator generates Android and iOS fixture records in parallel, waits
for both producers to succeed, then concatenates their stdout files in Android,
iOS order. Each producer writes one LF-terminated ASCII record. Keep stderr
separate. The target reads stdin through EOF before creating any Tk widgets and
rejects any changed bytes, extra bytes, wrong order, or editor ID other than 1.

Use a preloaded Ubuntu 24.04 image tagged `rete-prd684:ubuntu-24.04` with
`python3`, `python3-tk`, `xvfb`, and `xauth`. Run from the repository root.
The fresh container has loopback only, no host display or device mounts, a
read-only fixture mount, and Xvfb private to the container. The two `printf`
jobs below generate the standalone synthetic inputs. For a mobile comparison,
use the actual producer records in the same separate files.

```sh
docker run --rm --pull=never --network=none --user 1000:1000 \
  --cap-drop=ALL --security-opt=no-new-privileges --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --mount "type=bind,src=$PWD/client/tests/fixtures,dst=/fixtures,readonly" \
  rete-prd684:ubuntu-24.04 sh -eu -c '
    umask 077
    HOME=$(mktemp -d /tmp/rete-prd684.XXXXXXXX)
    export HOME
    TMPDIR=$HOME
    export TMPDIR
    python3 -B /fixtures/mobile-shortcut-target.test.py

    printf "%s\n" "RETE_MOBILE_SHORTCUT_V1 android 1 AltLeft+ KeyA+ KeyA- AltLeft-" > "$HOME/android" &
    android_pid=$!
    printf "%s\n" "RETE_MOBILE_SHORTCUT_V1 ios 1 AltLeft+ KeyA+ KeyA- AltLeft-" > "$HOME/ios" &
    ios_pid=$!
    wait "$android_pid"
    wait "$ios_pid"
    cat "$HOME/android" "$HOME/ios" > "$HOME/records"

    xvfb-run -a -s "-screen 0 800x600x24 -nolisten tcp" \
      python3 -B /fixtures/mobile-shortcut-target.py --synthetic < "$HOME/records"
  '
```

Expected stdout from the target:

```text
android editor=1 selections=1 held=0 other=untouched
ios editor=1 selections=1 held=0 other=untouched
```

After the byte-for-byte check, each line supplies its platform, editor ID, and
ordered key transitions. The two Tk Text widgets share the leaf name `editor`
under separate parent panes. The parsed ID selects the widget, and each parsed
transition maps to a widget-local Tk virtual event. A KeyA press with AltLeft
held triggers the widget's local Alt+A selection binding.

Each replay checks the receiving widget, transition order, one selection
invocation, empty held-key state, and the other widget's content, selection,
insertion cursor, and modified flag. Virtual events exercise Tk bindings
without forcing focus or sending native key events. Producer callback behavior
and native key delivery require separate evidence.

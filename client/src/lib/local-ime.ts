export function isKoreanImeKey(e: KeyboardEvent): boolean {
  return e.key === "HangulMode" || e.key === "HanjaMode" || e.code === "Lang1" || e.code === "Lang2";
}

// 远程应用的画面不是编辑框。让画面所在窗口的输入法在最近一次点击处组字，
// 只把已确认的文字交给该画面的输入队列，不借用剪贴板。
export class LocalIme {
  // Bound ambiguous input-only notifications when no native beforeinput arrives.
  private static readonly companionMs = 100;
  readonly field: HTMLTextAreaElement;
  private composing = false;
  // Text already confirmed by compositionend; a trailing input for the same
  // confirmation must not be sent again. Cleared by the next key or composition.
  private confirmed: string | null = null;
  private companionUntil = 0;
  // true waits for the interrupted end, then its text guards one companion input.
  private stale: boolean | string = false;
  private interruptedText = "";

  constructor(screen: HTMLElement, label: string, signal: AbortSignal, commit: (text: string) => void) {
    const doc = screen.ownerDocument;
    const field = this.field = doc.createElement("textarea");
    field.className = "remote-ime";
    field.tabIndex = -1;
    field.rows = 1;
    field.wrap = "off";
    field.autocomplete = "off";
    field.autocapitalize = "off";
    field.spellcheck = false;
    field.setAttribute("autocorrect", "off");
    field.setAttribute("aria-label", label);
    field.readOnly = true;
    screen.appendChild(field);
    // 弹窗激活、切换全屏和 Tab 导航都可能直接聚焦外层画面。
    screen.addEventListener("focus", () => field.focus({ preventScroll: true }), { signal });
    const active = () => !field.readOnly && doc.activeElement === field && doc.hasFocus() && !doc.hidden;
    const fresh = () => { this.confirmed = null; };
    // Chromium 点到别处会在 blur 之前用未选好的拼音触发 compositionend；
    // 点画面内部又不会失焦。两种情况都不能把旧的组字带到新的输入位置。
    doc.addEventListener("pointerdown", () => {
      this.confirmed = null;
      if (this.composing) this.reset();
    }, { capture: true, signal });
    field.addEventListener("beforeinput", (event) => {
      // A new native insertion can arrive without any physical key event.
      if (!active() || this.composing || event.isComposing || event.inputType !== "insertText" ||
          !event.data || !event.isTrusted) return;
      fresh();
      this.interruptedText = "";
      if (typeof this.stale === "string") this.stale = false;
    }, { signal });
    field.addEventListener("keydown", () => {
      fresh();
      // A later compositionend must still arm its own companion guard.
      if (!active()) return;
      this.interruptedText = "";
      if (typeof this.stale === "string") this.stale = false;
    }, { signal });
    field.addEventListener("compositionstart", () => {
      fresh();
      this.stale = false;
      this.interruptedText = "";
      this.composing = active();
      field.classList.toggle("composing", this.composing);
    }, { signal });
    field.addEventListener("compositionend", (e) => {
      // 取消、失焦或切换应用后迟到的 compositionend 不能提交旧的拼音。
      if (!this.composing) {
        if (this.stale === true) {
          this.stale = e.data || false;
          this.companionUntil = performance.now() + LocalIme.companionMs;
        }
        field.value = "";
        return;
      }
      const send = active();
      this.composing = false;
      field.classList.remove("composing");
      field.value = "";
      this.confirmed = e.data || null;
      this.companionUntil = performance.now() + LocalIme.companionMs;
      if (send && e.data) commit(e.data);
    }, { signal });
    field.addEventListener("input", (e) => {
      const { isComposing, inputType } = e as InputEvent;
      if (this.stale === true) {
        const text = field.value;
        field.value = "";
        // A canceled composition may never end. Keep watching for its late
        // end while allowing independent direct input on the active surface.
        if (isComposing || inputType !== "insertText" || !text || !active()) return;
        const duplicate = text === this.interruptedText && performance.now() < this.companionUntil;
        this.interruptedText = "";
        if (!duplicate) commit(text);
        return;
      }
      if (this.composing || isComposing) return;
      // 直接输入的字符（包括标点、表情）没有 composition 事件。只读实际新增的值：
      // compositionend 已清空编辑框，不能再发送尾随 input 的 data。
      const text = field.value;
      field.value = "";
      const confirmed = this.confirmed;
      this.confirmed = null;
      const interrupted = this.stale;
      this.stale = false;
      if (!text) return;
      // Some browsers deliver the companion input after compositionend with the
      // confirmed text. Keep consecutive identical user input intact.
      if ((text === confirmed || text === interrupted) && performance.now() < this.companionUntil) return;
      if (active() && inputType === "insertText") commit(text);
    }, { signal });
    field.addEventListener("paste", e => e.preventDefault(), { signal });
  }

  /** 不阻止浏览器处理组字、选词和普通字符；导航键和快捷键仍按物理键发送。 */
  handles(e: KeyboardEvent) {
    this.confirmed = null;
    if (isKoreanImeKey(e)) return true;
    if (this.composing || e.isComposing || e.keyCode === 229 || e.key === "Process") return true;
    if (e.key === "Dead" || e.key === "Compose") return true;
    if (e.metaKey || ((e.ctrlKey || e.altKey) && !e.getModifierState("AltGraph"))) return false;
    return !!e.key && Array.from(e.key).length === 1;
  }

  position(x: number, y: number) {
    this.field.style.setProperty("--ime-x", `${x * 100}%`);
    this.field.style.setProperty("--ime-y", `${y * 100}%`);
  }

  reset() {
    if (this.composing) {
      this.stale = true;
      this.interruptedText = this.field.value;
      this.companionUntil = performance.now() + LocalIme.companionMs;
    }
    // Reset can run between confirmation and its companion input.
    this.composing = false;
    this.field.classList.remove("composing");
    this.field.value = "";
  }
}

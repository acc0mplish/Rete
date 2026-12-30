# Source this fragment in the client shell before running:
#   . scripts/rete-ui-preview.sh
#   npm run tauri -- build   (or: npm run dev)
# It only exports the full preview profile and UI feature flags.
# Optional tools keep the user's consent and settings; no synthetic features.

export RETE_PROFILE=full
export VITE_RETE_REDESIGN=1
export VITE_RETE_TABS=1
export VITE_RETE_HOME=1
export VITE_RETE_LOCAL_HISTORY=1
export VITE_RETE_PALETTE=1
export VITE_RETE_TOOLBAR=1
export VITE_RETE_MINIMAP=1
export VITE_RETE_LOCAL_POWER=1
export VITE_RETE_WORKSPACE_LAYOUT=1
export VITE_RETE_LOCAL_SNIPPETS=1
export VITE_RETE_BACKUP=1
export VITE_RETE_VIEW_FILTER=1
export VITE_RETE_PROFILES=1
export VITE_RETE_MODIFIER=1
export VITE_RETE_KEYSTROKE=1
export VITE_RETE_KEYS=1

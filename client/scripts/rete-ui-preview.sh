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
# Enable read-only color mode diagnostics for preview unless explicitly set.
export VITE_RETE_COLOR_MODE="${VITE_RETE_COLOR_MODE-1}"
export VITE_RETE_COLOR_MODE_POLICY="${VITE_RETE_COLOR_MODE_POLICY-allow}"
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

# Desktop preview (the default) uses the macOS managed OTP profile on Darwin,
# which depends on native macOS owner authentication. The web preview cannot
# load those native modules, so for a web preview set RETE_UI_WEB=1 before
# sourcing this file in a fresh shell:
#   RETE_UI_WEB=1; export RETE_UI_WEB; . scripts/rete-ui-preview.sh
if [ "$(uname -s)" = Darwin ] && [ "${RETE_UI_WEB:-0}" != 1 ]; then
	# macOS managed OTP local preview profile (desktop only).
	# Preview only: uses existing macOS owner authentication. For managed
	# policy, use the configured values. An empty RETE_OTP_REGISTRATION is
	# preserved so the invalid policy fails validation instead of defaulting.
	export RETE_APP_LOCK_MODULE=1
	export RETE_OTP_MODULE=1
	export RETE_APP_LOCK_IDLE_SECONDS="${RETE_APP_LOCK_IDLE_SECONDS:-300}"
	export RETE_OTP_REGISTRATION="${RETE_OTP_REGISTRATION-allow}"
fi

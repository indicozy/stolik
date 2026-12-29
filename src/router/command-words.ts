// The router's command words (`/list`, `/away`, ...). A leaf module with no imports, so the config check
// (brain/profiles.ts, run when config.json loads) can read the list without loading the router. state.ts re-exports it.
export const ROUTER_COMMANDS = ['list', 'away', 'here', 'help', 'start', 'lock', 'resume', 'oc', 'close', 'addons', 'usage', 'debug', 'model', 'profiles', 'backends', 'silent', 'keepwarm', 'pending'] as const

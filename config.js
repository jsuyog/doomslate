// Relay endpoint — the phone's permanent ngrok static domain (RAM-only DoomSlate sync relay).
// If the relay ever moves, change this value AND the connect-src host in index.html's CSP, then rebuild.
window.DOOMSLATE_RELAY = "wss://plating-segment-unveiling.ngrok-free.dev";

// A light, non-blocking notice ("saved", "copied", "that didn't work") —
// unlike confirm.js's notify(), which is a blocking alert reserved for
// things a player MUST acknowledge (booted from a room, room full), a
// toast is glanceable and disappears on its own. Plain exported functions,
// same shape as confirmAsync/notify, rather than a Context provider — one
// <ToastHost /> mounted once at the app root (see App.js) subscribes and
// renders whatever comes through.
let listeners = [];
let nextId = 1;

export function showToast(message, { type = "info" } = {}) {
  const toast = { id: nextId++, message, type };
  listeners.forEach((fn) => fn(toast));
}

export function subscribeToasts(fn) {
  listeners.push(fn);
  return () => {
    listeners = listeners.filter((l) => l !== fn);
  };
}

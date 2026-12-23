import { toast } from "../lib/toast.js";
import { shareAccount } from "./settings.js";

let registration = null;
let reloading = false;

function offer(worker) {
  toast("A new version is ready.", { action: "Reload", duration: 60000, onAction: () => { reloading = true; worker.postMessage("activate"); } });
}

/** Installs the service worker. A new version waits until the user agrees, so music never stops. */
export async function startServiceWorker() {
  if (!navigator.serviceWorker || !import.meta.env.PROD) return;
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (reloading) location.reload(); });
  try {
    registration = await navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
  } catch (err) {
    console.warn("The service worker could not be installed:", err);
    return;
  }
  if (registration.waiting && navigator.serviceWorker.controller) offer(registration.waiting);
  registration.addEventListener("updatefound", () => {
    const worker = registration.installing;
    worker.addEventListener("statechange", () => {
      if (worker.state === "installed" && navigator.serviceWorker.controller) offer(worker);
    });
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) registration.update().catch(() => {}); });
  shareAccount();
}

export async function checkForUpdate() {
  if (!registration) return toast("Updates are only available in the installed site.");
  if (registration.waiting) return offer(registration.waiting);
  try {
    await registration.update();
  } catch (_) {
    return toast("Could not check for updates.");
  }
  return registration.installing || registration.waiting ? undefined : toast("You have the newest version.");
}

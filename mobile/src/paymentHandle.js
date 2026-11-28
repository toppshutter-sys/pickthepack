import AsyncStorage from "@react-native-async-storage/async-storage";

const STORAGE_KEY = "pick-the-pack:penny-pinch-handle";

// The player's own Penny Pinch phone number or username, remembered on
// this device so they don't retype it every game night. Sent to the
// server only to show on the settle-up checklist to whoever owes them.

export async function loadPaymentHandle() {
  try {
    return (await AsyncStorage.getItem(STORAGE_KEY)) || "";
  } catch {
    return "";
  }
}

export async function savePaymentHandle(handle) {
  try {
    if (handle) await AsyncStorage.setItem(STORAGE_KEY, handle);
    else await AsyncStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore — it just won't be remembered next time
  }
}

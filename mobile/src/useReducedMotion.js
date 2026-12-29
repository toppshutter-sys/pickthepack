import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

function webPreference() {
  return typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** True when the player's device asks for less motion. Every looping animation must check this. */
export function useReducedMotion() {
  const [reduced, setReduced] = useState(webPreference);
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((v) => live && setReduced(!!v))
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", (v) => setReduced(!!v));
    return () => {
      live = false;
      if (sub) sub.remove();
    };
  }, []);
  return reduced;
}

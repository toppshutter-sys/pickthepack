import React, { useEffect, useRef, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet, Platform, Animated, Easing } from "react-native";
import * as Clipboard from "expo-clipboard";
import GlassPanel from "./GlassPanel";
import GradientButton from "./GradientButton";
import { useReducedMotion } from "../useReducedMotion";
import { colors } from "../theme";

// The pointer arrow must escape every transformed ancestor (fade-ins,
// glass panels), or position: fixed sticks to that ancestor instead of the
// screen — so on web it's portalled straight into <body>.
const ReactDOM = Platform.OS === "web" ? require("react-dom") : null;

const DISMISS_KEY = "pick-the-pack:install-dismissed-at";
const DISMISS_FOR_MS = 7 * 24 * 60 * 60 * 1000;

function ua() {
  return typeof navigator === "undefined" ? "" : navigator.userAgent || "";
}

function isAlreadyInstalled() {
  if (typeof window === "undefined") return false;
  const standaloneMedia = window.matchMedia && window.matchMedia("(display-mode: standalone)").matches;
  return standaloneMedia || window.navigator.standalone === true;
}

// iPadOS 13+ reports itself as a Mac, hence the touch-points check.
function isIOS() {
  if (typeof navigator === "undefined") return false;
  return /iPad|iPhone|iPod/.test(ua()) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isAndroid() {
  return /Android/i.test(ua());
}

/**
 * Built-in browsers inside other apps (Instagram, Facebook, TikTok,
 * Snapchat, LinkedIn, X, the Google app, plain Android WebViews). None of
 * them can install a web app, and invite links shared in chats often open
 * in one — so the first job there is getting the player into a real
 * browser. WhatsApp on iPhone opens links in a Safari sheet that looks
 * identical to Safari from here, so it can't be detected; the iPhone steps
 * below mention it instead.
 */
function inAppBrowserName() {
  const s = ua();
  if (/Instagram/i.test(s)) return "Instagram";
  if (/FBAN|FBAV|FB_IAB|FBIOS/i.test(s)) return "Facebook";
  if (/musical_ly|BytedanceWebview|TikTok/i.test(s)) return "TikTok";
  if (/Snapchat/i.test(s)) return "Snapchat";
  if (/LinkedInApp/i.test(s)) return "LinkedIn";
  if (/Twitter/i.test(s)) return "X";
  if (/Line\//i.test(s)) return "LINE";
  if (/GSA\//i.test(s)) return "the Google app";
  if (isAndroid() && /; wv\)/.test(s)) return "this app";
  return null;
}

/** Which iPhone browser we're in, since the Share button sits in a different place in each. */
function iosBrowser() {
  const s = ua();
  if (/CriOS/i.test(s)) return "chrome";
  if (/FxiOS/i.test(s)) return "firefox";
  if (/EdgiOS/i.test(s)) return "edge";
  return "safari";
}

function recentlyDismissed() {
  try {
    const at = Number(window.localStorage.getItem(DISMISS_KEY));
    return at > 0 && Date.now() - at < DISMISS_FOR_MS;
  } catch {
    return false;
  }
}

function openInChromeOnAndroid() {
  const { host, pathname, search } = window.location;
  const fallback = encodeURIComponent(window.location.href);
  window.location.href = `intent://${host}${pathname}${search}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${fallback};end`;
}

const TITLES = {
  home: "Install Pick the Pack",
  lobby: "Playing tonight? Install the app",
  afterRound: "Keep Pick the Pack on your home screen",
};

/** iOS "Share" glyph (a box with an arrow out of the top), drawn with plain views so it renders on every platform. */
function ShareGlyph() {
  return (
    <View style={glyph.wrap} accessible role="img" aria-label="Share icon">
      <View style={glyph.arrowHead} />
      <View style={glyph.arrowStem} />
      <View style={glyph.box} />
    </View>
  );
}

function Step({ n, children }) {
  return (
    <View style={styles.step}>
      <Text style={styles.stepNum}>{n}</Text>
      <View style={styles.stepBody}>{children}</View>
    </View>
  );
}

/**
 * A bouncing arrow fixed to the edge of the screen, pointing at where the
 * browser's Share button actually is (bottom of Safari, top-right of
 * Chrome on iPhone). Shown for a few seconds after "Show me where".
 */
function PointerArrow({ where, onDone }) {
  const bounce = useRef(new Animated.Value(0)).current;
  const reducedMotion = useReducedMotion();
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(bounce, { toValue: 1, duration: 420, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        Animated.timing(bounce, { toValue: 0, duration: 420, easing: Easing.in(Easing.quad), useNativeDriver: true }),
      ])
    );
    if (!reducedMotion) loop.start();
    const t = setTimeout(onDone, 9000);
    return () => {
      loop.stop();
      clearTimeout(t);
    };
  }, [bounce, onDone, reducedMotion]);
  const up = where === "top-right";
  const shift = bounce.interpolate({ inputRange: [0, 1], outputRange: [0, up ? -10 : 10] });
  return (
    <Animated.View pointerEvents="none" style={[styles.pointer, up ? styles.pointerTopRight : styles.pointerBottom, { transform: [{ translateY: shift }] }]}>
      {up ? <Text style={styles.pointerText}>▲</Text> : null}
      <Text style={styles.pointerLabel}>{up ? "Share is up here" : "Share is down here"}</Text>
      {up ? null : <Text style={styles.pointerText}>▼</Text>}
    </Animated.View>
  );
}

/**
 * "Install the app" nudge. index.html's beforeinstallprompt listener
 * suppresses the browser's own install UI for every visitor, so this is
 * the only install affordance anyone gets. Three cases:
 *   1. Inside another app's built-in browser → get them into a real
 *      browser first (Android: one tap to open in Chrome; iPhone: copy the
 *      link / "Open in Safari" from that app's menu).
 *   2. Chrome/Edge/Samsung → the browser's real install prompt, one tap.
 *   3. iPhone/iPad → Apple has no install API, so a short visual guide to
 *      Share → Add to Home Screen, tailored to the browser, with an arrow
 *      that points at the Share button.
 * Mounted on the home screen, in the lobby, and between rounds (context
 * prop picks the headline). Renders nothing on native builds, when already
 * installed, when the browser can't install, or for a week after "Not now".
 */
export default function InstallPrompt({ context = "home" }) {
  const [hasPrompt, setHasPrompt] = useState(() => typeof window !== "undefined" && !!window.__pwaInstallPrompt);
  const [hidden, setHidden] = useState(() => Platform.OS !== "web" || isAlreadyInstalled() || recentlyDismissed());
  const [showSteps, setShowSteps] = useState(context === "home");
  const [pointing, setPointing] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const onAvailable = () => setHasPrompt(true);
    const onInstalled = () => setHidden(true);
    window.addEventListener("pwa-install-available", onAvailable);
    window.addEventListener("pwa-installed", onInstalled);
    return () => {
      window.removeEventListener("pwa-install-available", onAvailable);
      window.removeEventListener("pwa-installed", onInstalled);
    };
  }, []);

  if (hidden) return null;
  const inApp = inAppBrowserName();
  const ios = isIOS();
  const mode = inApp ? "in-app" : hasPrompt ? "prompt" : ios ? "ios" : null;
  if (!mode) return null;

  function dismiss() {
    setHidden(true);
    try {
      window.localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch {
      // Not persisting the dismissal just means it may show again — fine.
    }
  }

  async function install() {
    const prompt = window.__pwaInstallPrompt;
    if (!prompt) return;
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } catch {
      // Prompt already used or blocked — nothing to recover, just hide it.
    }
    window.__pwaInstallPrompt = null;
    setHidden(true);
  }

  async function copyLink() {
    try {
      await Clipboard.setStringAsync(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard blocked — the instructions still work without it.
    }
  }

  const why = ios
    ? "On iPhone, “your turn” alerts only work once Pick the Pack is on your Home Screen."
    : "It opens full screen, straight into your room, with alerts for your turn.";

  let content;
  if (mode === "in-app") {
    content = (
      <>
        <Text style={styles.body}>
          You opened this inside {inApp}, which can't install apps. Open it in {ios ? "Safari" : "Chrome"} first.
        </Text>
        {ios ? (
          <View style={styles.steps}>
            <Step n="1">
              <Text style={styles.stepText}>Tap the ••• or menu button in {inApp}'s browser</Text>
            </Step>
            <Step n="2">
              <Text style={styles.stepText}>Choose “Open in Safari” (or “Open in browser”)</Text>
            </Step>
            <Step n="3">
              <Text style={styles.stepText}>No such option? Copy the link and paste it into Safari</Text>
            </Step>
          </View>
        ) : (
          <View style={styles.buttonWrap}>
            <GradientButton onPress={openInChromeOnAndroid}>Open in Chrome</GradientButton>
          </View>
        )}
        <View style={styles.buttonWrap}>
          <GradientButton variant="secondary" onPress={copyLink}>
            {copied ? "Link copied ✓" : "Copy link"}
          </GradientButton>
        </View>
      </>
    );
  } else if (mode === "prompt") {
    content = (
      <>
        <Text style={styles.body}>{why}</Text>
        <View style={styles.buttonWrap}>
          <GradientButton onPress={install}>Install app</GradientButton>
        </View>
      </>
    );
  } else {
    const browser = iosBrowser();
    const shareSpot = browser === "safari" ? "at the bottom of Safari" : browser === "chrome" ? "in the address bar at the top" : "in the browser menu";
    content = (
      <>
        <Text style={styles.body}>{why}</Text>
        {showSteps ? (
          <>
            <View style={styles.steps}>
              <Step n="1">
                <View style={styles.inlineRow}>
                  <Text style={styles.stepText}>Tap Share </Text>
                  <ShareGlyph />
                  <Text style={styles.stepText}> {shareSpot}</Text>
                </View>
                {browser === "safari" ? <Text style={styles.stepHint}>Don't see it? Tap ••• first, then Share.</Text> : null}
              </Step>
              <Step n="2">
                <Text style={styles.stepText}>Scroll down and tap “Add to Home Screen”</Text>
                <Text style={styles.stepHint}>Not in the list? Tap “View More” or “Edit Actions”.</Text>
              </Step>
              <Step n="3">
                <Text style={styles.stepText}>Tap “Add” — Pick the Pack appears on your Home Screen</Text>
              </Step>
            </View>
            {browser === "safari" || browser === "chrome" ? (
              <View style={styles.buttonWrap}>
                <GradientButton variant="secondary" onPress={() => setPointing(true)}>
                  Show me where
                </GradientButton>
              </View>
            ) : null}
          </>
        ) : (
          <View style={styles.buttonWrap}>
            <GradientButton onPress={() => setShowSteps(true)}>How to install (3 taps)</GradientButton>
          </View>
        )}
        {pointing && ReactDOM && typeof document !== "undefined"
          ? ReactDOM.createPortal(
              <PointerArrow where={browser === "chrome" ? "top-right" : "bottom"} onDone={() => setPointing(false)} />,
              document.body
            )
          : null}
      </>
    );
  }

  return (
    <GlassPanel style={styles.panel} borderColor={colors.aquaDim}>
      <Text style={styles.title}>📲 {mode === "in-app" ? "Open in your browser to install" : TITLES[context] || TITLES.home}</Text>
      {content}
      <TouchableOpacity role="button" aria-label="Not now, hide the install tip" onPress={dismiss} activeOpacity={0.7} style={styles.dismiss} hitSlop={{ top: 10, bottom: 10, left: 16, right: 16 }}>
        <Text style={styles.dismissText}>Not now</Text>
      </TouchableOpacity>
    </GlassPanel>
  );
}

const styles = StyleSheet.create({
  panel: { width: "100%", padding: 14, marginBottom: 16, alignItems: "center" },
  title: { color: colors.sunGold, fontSize: 15, fontWeight: "800", marginBottom: 6, textAlign: "center" },
  body: { color: colors.textSecondary, fontSize: 13, textAlign: "center", lineHeight: 18, marginBottom: 10 },
  steps: { width: "100%", marginBottom: 8 },
  step: { flexDirection: "row", alignItems: "flex-start", marginBottom: 8 },
  stepNum: { color: colors.sunGold, fontWeight: "800", fontSize: 14, width: 20 },
  stepBody: { flex: 1 },
  stepText: { color: colors.textPrimary, fontSize: 13, lineHeight: 19 },
  stepHint: { color: colors.textMuted, fontSize: 12, lineHeight: 17, marginTop: 2 },
  inlineRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
  buttonWrap: { width: "100%", marginBottom: 6 },
  dismiss: { paddingVertical: 6 },
  dismissText: { color: colors.textMuted, fontSize: 12 },
  pointer: { position: Platform.OS === "web" ? "fixed" : "absolute", zIndex: 1000, alignItems: "center" },
  pointerBottom: { bottom: 8, left: 0, right: 0 },
  pointerTopRight: { top: 6, right: 14 },
  pointerText: { color: colors.sunGold, fontSize: 30, textShadowColor: "rgba(0,0,0,0.6)", textShadowRadius: 6 },
  pointerLabel: {
    color: "#1a1a14", backgroundColor: colors.sunGold, fontSize: 13, fontWeight: "800",
    paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, overflow: "hidden",
  },
});

const glyph = StyleSheet.create({
  wrap: { width: 16, height: 20, alignItems: "center", justifyContent: "flex-end" },
  arrowHead: {
    position: "absolute", top: 1, width: 7, height: 7,
    borderLeftWidth: 2, borderTopWidth: 2, borderColor: colors.aqua, transform: [{ rotate: "45deg" }],
  },
  arrowStem: { position: "absolute", top: 2, width: 2, height: 11, backgroundColor: colors.aqua },
  box: { width: 14, height: 11, borderWidth: 2, borderTopWidth: 0, borderColor: colors.aqua, borderRadius: 2 },
});

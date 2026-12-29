import React, { useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Animated,
} from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { getSocket, emitWithAck } from "../socket";
import { notify } from "../confirm";
import { loadPaymentHandle, savePaymentHandle } from "../paymentHandle";
import { PENNY_PINCH_ENABLED } from "../features";
import GradientButton from "../components/GradientButton";
import Logo from "../components/Logo";
import InstallPrompt from "../components/InstallPrompt";
import RulesModal from "../components/RulesModal";
import TermsModal from "../components/TermsModal";
import { centeredContent } from "../responsive";
import { colors } from "../theme";

const STORAGE_KEY = "pick-the-pack:home-form";

export default function HomeScreen({ onEnterRoom }) {
  const [serverUrl, setServerUrl] = useState("https://pick-the-pack-server.onrender.com");
  const [playerName, setPlayerName] = useState("");
  const [paymentHandle, setPaymentHandle] = useState("");
  const [packAmount, setPackAmount] = useState(5);
  const [joinCode, setJoinCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showServerField, setShowServerField] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const [showTerms, setShowTerms] = useState(false);

  const fadeIn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(fadeIn, { toValue: 1, duration: 420, useNativeDriver: true }).start();
  }, []);

  useEffect(() => {
    AsyncStorage.getItem(STORAGE_KEY).then((raw) => {
      if (!raw) return;
      try {
        const saved = JSON.parse(raw);
        if (saved.serverUrl) setServerUrl(saved.serverUrl);
        if (saved.playerName) setPlayerName(saved.playerName);
      } catch {
        // ignore corrupt cache
      }
    });
    if (PENNY_PINCH_ENABLED) loadPaymentHandle().then((saved) => {
      if (saved) setPaymentHandle(saved);
    });
  }, []);

  // An invite link (see inviteLink.js) opens the web app with ?code=XXXXX —
  // pre-fill the join field so the recipient just needs to enter their name.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const codeParam = params.get("code");
    if (codeParam) {
      setJoinCode(codeParam.toUpperCase());
      // Clean the URL so refreshing or re-sharing it doesn't repeat/stick.
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, []);

  function persist(next) {
    AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next)).catch(() => {});
  }

  async function handleCreate() {
    setError("");
    if (!playerName.trim()) return setError("Enter your name first.");
    setBusy(true);
    try {
      const socket = getSocket(serverUrl.trim());
      await waitForConnect(socket);
      // Attach this BEFORE emitting create-room: the server sends the
      // ack and the first room-state back to back, and App.js's listener
      // only gets subscribed after this promise resolves and triggers a
      // re-render — on a fast connection that room-state can arrive and
      // be lost before that subscription exists. Listening first closes
      // the race entirely.
      const initialRoomState = new Promise((resolve) => socket.once("room-state", resolve));
      const res = await emitWithAck(socket, "create-room", { playerName, packAmount, paymentHandle });
      persist({ serverUrl, playerName });
      if (PENNY_PINCH_ENABLED) savePaymentHandle(paymentHandle);
      onEnterRoom({ socket, code: res.code, playerName, seatToken: res.seatToken, serverUrl, initialRoomState: await initialRoomState });
    } catch (e) {
      setError(e.message || "Could not create room. Check the server address.");
    } finally {
      setBusy(false);
    }
  }

  async function handleJoin() {
    setError("");
    if (!playerName.trim()) return setError("Enter your name first.");
    if (!joinCode.trim()) return setError("Enter a room code.");
    setBusy(true);
    try {
      const socket = getSocket(serverUrl.trim());
      await waitForConnect(socket);
      const initialRoomState = new Promise((resolve) => socket.once("room-state", resolve));
      const res = await emitWithAck(socket, "join-room", { code: joinCode.trim(), playerName, paymentHandle });
      persist({ serverUrl, playerName });
      if (PENNY_PINCH_ENABLED) savePaymentHandle(paymentHandle);
      onEnterRoom({ socket, code: res.code, playerName, seatToken: res.seatToken, serverUrl, initialRoomState: await initialRoomState });
    } catch (e) {
      const message = e.message || "Could not join room. Check the code and server address.";
      setError(message);
      // A room being full isn't something a quick glance at inline form
      // text reliably catches — it reads too much like any other typo
      // error. A real alert makes it unmistakable that THIS is why they
      // can't get in, not a mistyped code or name — and spells out what
      // to actually do about it (there's nothing to retry here; a seat
      // has to open up first).
      if (/Room is full/.test(message)) {
        notify("Room full", "This room already has 6 players. You'll need to wait until a seat opens up before you can join.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <ScrollView contentContainerStyle={styles.container}>
        <Animated.View style={{ opacity: fadeIn, alignItems: "center", transform: [{ translateY: fadeIn.interpolate({ inputRange: [0, 1], outputRange: [10, 0] }) }] }}>
          <View style={styles.logoWrap}>
            <Logo size={92} />
          </View>
          <Text style={styles.title}>Pick the Pack</Text>
          <Text style={styles.welcome}>Welcome! 🌴</Text>
          <Text style={styles.subtitle}>Choose your pack, join the room.</Text>
          <TouchableOpacity onPress={() => setShowRules(true)} activeOpacity={0.7} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}>
            <Text style={styles.rulesLink}>❓ How to Play</Text>
          </TouchableOpacity>
        </Animated.View>

        <RulesModal visible={showRules} onClose={() => setShowRules(false)} />

        {/* index.html's beforeinstallprompt listener suppresses the
            browser's own native install UI unconditionally, for every
            visitor — not just invite-link arrivals — so this has to be
            unconditional too, or a host who creates a table (or anyone who
            bookmarks/revisits the bare URL) loses the install affordance
            entirely instead of getting this substitute for it. Safe to
            always mount: InstallPrompt's own logic already hides itself
            when already installed, already dismissed, or the browser
            offers no way to install. */}
        <InstallPrompt />

        {showServerField ? (
          <>
            <Text style={styles.label}>Server address</Text>
            <TextInput
              style={styles.input}
              value={serverUrl}
              onChangeText={setServerUrl}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="https://pick-the-pack-server.onrender.com"
              placeholderTextColor="#9c8f78"
            />
            <Text style={styles.hint}>
              Your computer's LAN IP + port while the server runs locally (not "localhost" — see the
              README), or a hosted "https://..." address if you've deployed the server — see DEPLOYMENT.md.
            </Text>
          </>
        ) : (
          <TouchableOpacity onPress={() => setShowServerField(true)} activeOpacity={0.7} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}>
            <Text style={styles.advancedLink}>Advanced: change server address</Text>
          </TouchableOpacity>
        )}

        <Text style={styles.label}>Your name</Text>
        <TextInput
          style={styles.input}
          value={playerName}
          onChangeText={setPlayerName}
          maxLength={20}
          placeholder="e.g. Rosario"
          placeholderTextColor="#9c8f78"
        />

        {PENNY_PINCH_ENABLED && (
          <>
        <Text style={styles.label}>Your Penny Pinch (optional)</Text>
        <TextInput
          style={styles.input}
          value={paymentHandle}
          onChangeText={setPaymentHandle}
          maxLength={100}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          textContentType="username"
          placeholder="Penny Pinch username or email"
          placeholderTextColor="#9c8f78"
        />
        {!paymentHandle.trim() && (
          <Text style={styles.hint}>Add it so the rest of the table knows how to square up with you — you can also add it later.</Text>
        )}
          </>
        )}

        <Text style={styles.label}>Pack</Text>
        <View style={styles.packRow}>
          {[5, 10].map((amt) => (
            <TouchableOpacity
              key={amt}
              style={[styles.packButton, packAmount === amt && styles.packButtonActive]}
              onPress={() => setPackAmount(amt)}
              activeOpacity={0.8}
            >
              <Text style={[styles.packButtonText, packAmount === amt && styles.packButtonTextActive]}>
                Pack {amt}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {error ? <Text style={styles.error}>{error}</Text> : null}

        <GradientButton onPress={handleCreate} disabled={busy} style={styles.primaryButton}>
          {busy ? "Working…" : "Create Room"}
        </GradientButton>

        <View style={styles.divider} />

        <Text style={styles.label}>Room code</Text>
        <TextInput
          style={styles.input}
          value={joinCode}
          onChangeText={(t) => setJoinCode(t.toUpperCase())}
          autoCapitalize="characters"
          placeholder="ABCDE"
          placeholderTextColor="#9c8f78"
        />
        <GradientButton onPress={handleJoin} disabled={busy} variant="secondary" style={styles.secondaryButton}>
          {busy ? "Working…" : "Join Room"}
        </GradientButton>

        <Text style={styles.footnote}>
          Buy-ins and the pot are tracked in-app as numbers only — no real money moves through this app.
          Square up with each other however you normally would.
        </Text>
        <TouchableOpacity onPress={() => setShowTerms(true)} activeOpacity={0.7} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }} style={styles.termsLinkWrap}>
          <Text style={styles.termsLink}>Terms of Service</Text>
        </TouchableOpacity>
        <TermsModal visible={showTerms} onClose={() => setShowTerms(false)} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function waitForConnect(socket) {
  if (socket.connected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Couldn't reach the server. Check the address and that it's running."));
    }, 6000);
    function onConnect() {
      cleanup();
      resolve();
    }
    function onError(err) {
      cleanup();
      reject(new Error("Connection failed: " + (err.message || "unknown error")));
    }
    function cleanup() {
      clearTimeout(timeout);
      socket.off("connect", onConnect);
      socket.off("connect_error", onError);
    }
    socket.on("connect", onConnect);
    socket.on("connect_error", onError);
  });
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { ...centeredContent, padding: 24, paddingTop: 64, paddingBottom: 48 },
  logoWrap: { marginBottom: 14 },
  title: { fontSize: 32, fontWeight: "800", color: colors.sunGold, textAlign: "center", letterSpacing: 0.3, textShadowColor: "rgba(245,167,90,0.45)", textShadowRadius: 14, textShadowOffset: { width: 0, height: 0 } },
  welcome: { fontSize: 15, fontWeight: "700", color: colors.aqua, textAlign: "center", marginTop: 6 },
  subtitle: { fontSize: 14, color: colors.textSecondary, textAlign: "center", marginTop: 4, marginBottom: 24 },
  label: { color: colors.textPrimary, marginTop: 12, marginBottom: 4, fontWeight: "600" },
  hint: { color: colors.textMuted, fontSize: 12, marginBottom: 4 },
  advancedLink: { color: colors.textMuted, fontSize: 12, marginTop: 8, textDecorationLine: "underline" },
  termsLinkWrap: { alignSelf: "center", marginTop: 10 },
  termsLink: { color: colors.textSecondary, fontSize: 12, textDecorationLine: "underline" },
  rulesLink: { color: colors.sunGold, fontSize: 13, fontWeight: "700", marginTop: 10, textDecorationLine: "underline" },
  input: {
    backgroundColor: "rgba(253,246,232,0.94)",
    borderRadius: 12,
    paddingHorizontal: 13,
    paddingVertical: 11,
    fontSize: 16,
    color: "#1a1a1a",
  },
  packRow: { flexDirection: "row", gap: 10, marginTop: 4 },
  packButton: {
    flex: 1,
    borderWidth: 1,
    borderColor: colors.aquaDim,
    backgroundColor: "rgba(94,231,208,0.05)",
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: "center",
    marginRight: 8,
  },
  packButtonActive: { backgroundColor: colors.sunAmber, borderColor: colors.sunGold },
  packButtonText: { color: colors.aqua, fontWeight: "700" },
  packButtonTextActive: { color: "#2a1a0a" },
  primaryButton: { marginTop: 20 },
  secondaryButton: { marginTop: 12 },
  divider: { height: 1, backgroundColor: colors.aquaDim, marginVertical: 24 },
  error: { color: colors.negative, marginTop: 12, textAlign: "center" },
  footnote: { color: colors.textMuted, fontSize: 12, textAlign: "center", marginTop: 32 },
});

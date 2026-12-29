import React, { useEffect, useRef, useState } from "react";
import { View, Text, TextInput, TouchableOpacity, StyleSheet, ScrollView, Animated, Modal } from "react-native";
import { emitWithAck } from "../socket";
import GradientButton from "../components/GradientButton";
import GlassPanel from "../components/GlassPanel";
import InviteButton from "../components/InviteButton";
import InstallPrompt from "../components/InstallPrompt";
import RoundHistoryPanel from "../components/RoundHistoryPanel";
import ActivityLogPanel from "../components/ActivityLogPanel";
import RulesModal from "../components/RulesModal";
import TermsModal from "../components/TermsModal";
import OverflowMenu from "../components/OverflowMenu";
import { savePaymentHandle } from "../paymentHandle";
import { PENNY_PINCH_ENABLED } from "../features";
import { centeredContent } from "../responsive";
import { confirmAsync } from "../confirm";
import { showToast } from "../toast";
import { shareInvite } from "../inviteLink";
import { colors } from "../theme";

export default function LobbyScreen({ socket, roomState, code, onLeaveRoom }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const [showTerms, setShowTerms] = useState(false);
  const [editingHandle, setEditingHandle] = useState(false);
  const me = roomState.players[roomState.you];
  const [handleDraft, setHandleDraft] = useState((me && me.paymentHandle) || "");

  const fadeIn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(fadeIn, { toValue: 1, duration: 400, useNativeDriver: true }).start();
  }, []);

  async function handleStart() {
    setError("");
    setBusy(true);
    try {
      await emitWithAck(socket, "start-round", { code });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  function handleShare() {
    setLinkCopied(false);
    shareInvite(code, {
      onCopied: () => {
        setLinkCopied(true);
        setTimeout(() => setLinkCopied(false), 3000);
      },
    });
  }

  async function leaveRoom() {
    setError("");
    setBusy(true);
    try {
      await emitWithAck(socket, "leave-room", { code });
      onLeaveRoom();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  async function handleLeave() {
    const confirmed = await confirmAsync("Leave room?", "You'll give up your seat.", "Leave");
    if (confirmed) leaveRoom();
  }

  async function saveHandle() {
    const handle = handleDraft.trim();
    try {
      await emitWithAck(socket, "set-payment-handle", { code, handle });
      savePaymentHandle(handle);
      showToast("Penny Pinch handle saved", { type: "success" });
      setEditingHandle(false);
    } catch (e) {
      showToast(e.message, { type: "error" });
    }
  }

  const canStart = roomState.players.length >= 2;
  const hasRoomForMore = roomState.players.length < 6;

  return (
    <View style={styles.flex}>
      {/* Fixed to the screen's own corner, not the scroll content — stays
          reachable regardless of how far the player list scrolls. Replaces
          what used to be two separate footer links (How to Play, plus
          Terms only ever reachable pre-join on Home) with one menu, and
          adds the one genuine gap neither covered: editing your Penny
          Pinch handle without leaving and rejoining. */}
      <View style={styles.overflowWrap}>
        <OverflowMenu
          items={[
            ...(PENNY_PINCH_ENABLED
              ? [{ label: "✏️ Edit Penny Pinch handle", onPress: () => { setHandleDraft((me && me.paymentHandle) || ""); setEditingHandle(true); } }]
              : []),
            { label: "❓ How to Play", onPress: () => setShowRules(true) },
            { label: "📜 Terms of Service", onPress: () => setShowTerms(true) },
          ]}
        />
      </View>
      <ScrollView contentContainerStyle={styles.container}>
        <Animated.View style={{ opacity: fadeIn, alignItems: "center", width: "100%" }}>
          <Text style={styles.title}>Room {code}</Text>
          {hasRoomForMore ? (
            <View style={styles.inviteBlock}>
              <InviteButton onPress={handleShare} copied={linkCopied} />
              <Text style={styles.shareHint}>WhatsApp, iMessage, text, email…</Text>
            </View>
          ) : (
            <Text style={styles.shareHint}>Room full (6/6)</Text>
          )}

          <Text style={styles.packLabel}>Pack {roomState.packAmount} — everyone antes {roomState.packAmount} each round</Text>

          <View style={styles.playerList}>
            {roomState.players.map((p, i) => (
              <PlayerRow key={i} index={i} name={p.name} isDealer={i === roomState.dealerIndex} connected={p.connected} />
            ))}
          </View>

          {!canStart && <Text style={styles.hint}>Need at least 2 players to start.</Text>}
          {error ? <Text style={styles.error}>{error}</Text> : null}

          <GradientButton onPress={handleStart} disabled={!canStart || busy} style={styles.startButton}>
            {busy ? "Dealing…" : "Start Round"}
          </GradientButton>

          <TouchableOpacity onPress={handleLeave} disabled={busy} activeOpacity={0.7} style={styles.leaveButton} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}>
            <Text style={styles.leaveText}>Leave room</Text>
          </TouchableOpacity>

          <InstallPrompt context="lobby" />

          <Text style={styles.footnote}>
            Everyone antes {roomState.packAmount} into the pot when the round starts. Go around the
            room matching cards until someone matches their whole hand and takes the pot.
          </Text>

          <RoundHistoryPanel history={roomState.history} />
          <ActivityLogPanel log={roomState.log} />
        </Animated.View>
      </ScrollView>

      <RulesModal visible={showRules} onClose={() => setShowRules(false)} />
      <TermsModal visible={showTerms} onClose={() => setShowTerms(false)} />
      <PaymentHandleModal
        visible={editingHandle}
        draft={handleDraft}
        onChangeDraft={setHandleDraft}
        onSave={saveHandle}
        onClose={() => setEditingHandle(false)}
      />
    </View>
  );
}

/**
 * A small modal for editing your own Penny Pinch handle from the lobby —
 * same backdrop-dismiss structure as RulesModal/TermsModal, and the same
 * fields SquareUpCard's in-game editor already uses, just reachable
 * before any hand's been played (previously the only way to fix a typo
 * before then was to leave and rejoin).
 */
function PaymentHandleModal({ visible, draft, onChangeDraft, onSave, onClose }) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <TouchableOpacity style={styles.modalBackdrop} activeOpacity={1} onPress={onClose}>
        <TouchableOpacity activeOpacity={1} onPress={(e) => e.stopPropagation && e.stopPropagation()} style={styles.modalCardWrap}>
          <GlassPanel style={styles.modalCard} borderColor={colors.sunGold}>
            <Text style={styles.modalTitle}>✏️ Edit Penny Pinch</Text>
            <Text style={styles.modalLabel}>Shown to anyone who ends up owing you after a hand.</Text>
            <TextInput
              style={styles.modalInput}
              value={draft}
              onChangeText={onChangeDraft}
              maxLength={100}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              textContentType="username"
              placeholder="Penny Pinch username or email"
              placeholderTextColor="#9c8f78"
            />
            <GradientButton onPress={onSave} disabled={!draft.trim()} style={styles.modalSaveButton}>
              Save
            </GradientButton>
          </GlassPanel>
        </TouchableOpacity>
      </TouchableOpacity>
    </Modal>
  );
}

/** One seated player's row — settles in with a slight per-row stagger. */
function PlayerRow({ index, name, isDealer, connected }) {
  const enter = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(enter, { toValue: 1, duration: 320, delay: index * 70, useNativeDriver: true }).start();
  }, []);

  return (
    <Animated.View
      style={{ opacity: enter, transform: [{ translateX: enter.interpolate({ inputRange: [0, 1], outputRange: [-14, 0] }) }], marginBottom: 8 }}
    >
      <GlassPanel style={styles.playerRow}>
        <Text style={styles.playerName}>
          {name} {isDealer ? "♠ (deals first)" : ""}
        </Text>
        <Text style={[styles.playerStatus, !connected && styles.playerStatusOffline]}>{connected ? "ready" : "disconnected"}</Text>
      </GlassPanel>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  overflowWrap: { position: "absolute", top: 16, right: 16, zIndex: 20 },
  container: { ...centeredContent, padding: 24, paddingTop: 64, alignItems: "center" },
  title: { fontSize: 28, fontWeight: "800", color: colors.sunGold, letterSpacing: 0.3, textShadowColor: "rgba(245,167,90,0.4)", textShadowRadius: 10, textShadowOffset: { width: 0, height: 0 } },
  inviteBlock: { alignItems: "center", marginTop: 10, marginBottom: 18 },
  shareHint: { color: colors.textMuted, fontSize: 12, marginTop: 8 },
  packLabel: { color: colors.textPrimary, fontSize: 16, marginBottom: 20 },
  playerList: { width: "100%", marginBottom: 20 },
  playerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  playerName: { color: "#fff", fontSize: 16 },
  playerStatus: { color: colors.positive, fontSize: 13 },
  playerStatusOffline: { color: colors.textMuted },
  hint: { color: colors.textMuted, marginBottom: 12 },
  error: { color: colors.negative, marginBottom: 12 },
  startButton: { width: "100%", paddingHorizontal: 40 },
  leaveButton: { marginTop: 16 },
  leaveText: { color: colors.negative, fontSize: 14 },
  footnote: { color: colors.textMuted, fontSize: 12, marginTop: 20, textAlign: "center" },
  modalBackdrop: { flex: 1, backgroundColor: "rgba(2,20,18,0.72)", alignItems: "center", justifyContent: "center", padding: 20 },
  modalCardWrap: { width: "100%", maxWidth: 420 },
  modalCard: { width: "100%", padding: 20 },
  modalTitle: { color: colors.sunGold, fontSize: 19, fontWeight: "800", textAlign: "center", marginBottom: 10 },
  modalLabel: { color: colors.textSecondary, fontSize: 12.5, marginBottom: 10, textAlign: "center" },
  modalInput: {
    backgroundColor: "rgba(253,246,232,0.94)",
    borderRadius: 12,
    paddingHorizontal: 13,
    paddingVertical: 11,
    fontSize: 16,
    color: "#1a1a1a",
    marginBottom: 16,
  },
  modalSaveButton: { width: "100%" },
});

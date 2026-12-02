import React, { useState } from "react";
import { View, Text, TextInput, TouchableOpacity, StyleSheet } from "react-native";
import * as Clipboard from "expo-clipboard";
import GlassPanel from "./GlassPanel";
import { colors } from "../theme";

const TOUCH_PAD = { top: 10, bottom: 10, left: 10, right: 10 };

function money(n) {
  return `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
}

/**
 * "Square up" checklist shown between hands: who owes whom from the pot(s)
 * just won, each person's Penny Pinch handle to pay to, and a paid /
 * received tick on each line. Self-reported only — the app can't see
 * Penny Pinch and never moves money — and it never blocks anteing up:
 * the table decides together when everyone's squared up and antes in.
 */
export default function SettleUpPanel({ players, you, settlement, busy, onSetHandle, onMark }) {
  const me = players[you];
  const myHandle = (me && me.paymentHandle) || "";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(myHandle);
  const [copied, setCopied] = useState(null);

  if (!settlement || settlement.length === 0) return null;

  const handleFor = (name) => {
    const p = players.find((x) => x.name === name);
    return (p && p.paymentHandle) || "";
  };
  const done = settlement.filter((e) => e.received).length;
  // The handle is optional at join time (see HomeScreen) — the moment it
  // actually matters is winning a hand with nobody to pay you yet, so
  // that's when the editor opens itself instead of waiting for "edit".
  const iAmOwed = settlement.some((e) => e.to === me?.name);
  const showHandleEditor = editing || (!myHandle && iAmOwed);

  async function save() {
    const ok = await onSetHandle(draft.trim());
    if (ok) setEditing(false);
  }

  async function copy(text, key) {
    try {
      await Clipboard.setStringAsync(text);
      setCopied(key);
      setTimeout(() => setCopied((k) => (k === key ? null : k)), 1500);
    } catch {
      // ignore — the handle is still visible to read off the screen
    }
  }

  return (
    <GlassPanel style={styles.panel} borderColor={colors.rail}>
      <View style={styles.headerRow}>
        <Text style={styles.title}>💸 Square up</Text>
        <Text style={done === settlement.length ? styles.countDone : styles.count}>
          {done} of {settlement.length} squared up
        </Text>
      </View>

      {showHandleEditor ? (
        <View style={styles.handleEditor}>
          <Text style={styles.label}>Your Penny Pinch (so people can pay you)</Text>
          <View style={styles.handleRow}>
            <TextInput
              style={styles.input}
              value={draft}
              onChangeText={setDraft}
              maxLength={100}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              textContentType="username"
              placeholder="Penny Pinch username or email"
              placeholderTextColor="#9c8f78"
            />
            <TouchableOpacity onPress={save} disabled={busy} style={styles.saveButton} activeOpacity={0.8}>
              <Text style={styles.saveText}>Save</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : (
        <TouchableOpacity
          onPress={() => {
            setDraft(myHandle);
            setEditing(true);
          }}
          hitSlop={TOUCH_PAD}
          activeOpacity={0.7}
        >
          <Text style={styles.myHandle}>
            Your Penny Pinch: <Text style={styles.myHandleValue}>{myHandle || "not set"}</Text>
            <Text style={styles.editLink}> · {myHandle ? "edit" : "add"}</Text>
          </Text>
        </TouchableOpacity>
      )}

      {settlement.map((e, i) => {
        const iOwe = e.from === me?.name;
        const owedToMe = e.to === me?.name;
        const payTo = handleFor(e.to);
        const status = e.received ? "✓ squared up" : e.paid ? `sent — waiting for ${owedToMe ? "you" : e.to} to confirm` : "not paid yet";

        return (
          <View key={i} style={[styles.row, i > 0 && styles.rowDivider]}>
            <View style={styles.rowText}>
              <Text style={styles.line}>
                {iOwe ? (
                  <>You owe <Text style={styles.name}>{e.to}</Text></>
                ) : owedToMe ? (
                  <><Text style={styles.name}>{e.from}</Text> owes you</>
                ) : (
                  <><Text style={styles.name}>{e.from}</Text> → <Text style={styles.name}>{e.to}</Text></>
                )}{" "}
                <Text style={styles.amount}>{money(e.amount)}</Text>
              </Text>
              {iOwe && !e.received && (
                payTo ? (
                  <TouchableOpacity onPress={() => copy(payTo, i)} hitSlop={TOUCH_PAD} activeOpacity={0.7}>
                    <Text style={styles.payTo}>
                      Penny Pinch: <Text style={styles.payToValue}>{payTo}</Text>
                      <Text style={styles.editLink}> · {copied === i ? "copied!" : "copy"}</Text>
                    </Text>
                  </TouchableOpacity>
                ) : (
                  <Text style={styles.payToMissing}>{e.to} hasn't added their Penny Pinch yet</Text>
                )
              )}
              <Text style={e.received ? styles.statusDone : styles.status}>{status}</Text>
            </View>
            {iOwe && !e.received && (
              <TouchableOpacity onPress={() => onMark(i, "paid")} disabled={busy} style={[styles.tick, e.paid && styles.tickOn]} activeOpacity={0.8}>
                <Text style={[styles.tickText, e.paid && styles.tickTextOn]}>{e.paid ? "Sent ✓" : "I've paid"}</Text>
              </TouchableOpacity>
            )}
            {owedToMe && (
              <TouchableOpacity onPress={() => onMark(i, "received")} disabled={busy} style={[styles.tick, e.received && styles.tickOn]} activeOpacity={0.8}>
                <Text style={[styles.tickText, e.received && styles.tickTextOn]}>{e.received ? "Got it ✓" : "Got it"}</Text>
              </TouchableOpacity>
            )}
          </View>
        );
      })}

      <Text style={styles.footnote}>
        Send money in the Penny Pinch app. Pick the Pack doesn't process, check or guarantee payments. The winner
        deals the next hand when the table's ready.
      </Text>
    </GlassPanel>
  );
}

const styles = StyleSheet.create({
  panel: { width: "100%", padding: 14, marginBottom: 16 },
  headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 },
  title: { color: colors.sunGold, fontSize: 17, fontWeight: "800" },
  count: { color: colors.textMuted, fontSize: 12.5, fontWeight: "700" },
  countDone: { color: colors.positive, fontSize: 12.5, fontWeight: "700" },
  handleEditor: { marginBottom: 10 },
  label: { color: colors.textSecondary, fontSize: 12.5, marginBottom: 6 },
  handleRow: { flexDirection: "row", gap: 8, alignItems: "center" },
  input: {
    flex: 1,
    backgroundColor: "rgba(253,246,232,0.94)",
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 8,
    fontSize: 15,
    color: "#1a1a1a",
  },
  saveButton: { backgroundColor: colors.sunAmber, borderRadius: 10, paddingHorizontal: 14, paddingVertical: 9 },
  saveText: { color: "#1a1a1a", fontWeight: "800" },
  myHandle: { color: colors.textSecondary, fontSize: 12.5, marginBottom: 10 },
  myHandleValue: { color: colors.textPrimary, fontWeight: "700" },
  editLink: { color: colors.aqua, fontWeight: "700" },
  row: { flexDirection: "row", alignItems: "center", paddingVertical: 9, gap: 10 },
  rowDivider: { borderTopWidth: 1, borderTopColor: colors.aquaFaint },
  rowText: { flex: 1 },
  line: { color: colors.textPrimary, fontSize: 15 },
  name: { fontWeight: "700" },
  amount: { color: colors.sunGold, fontWeight: "800" },
  payTo: { color: colors.textSecondary, fontSize: 12.5, marginTop: 3 },
  payToValue: { color: colors.textPrimary, fontWeight: "700" },
  payToMissing: { color: colors.negative, fontSize: 12.5, marginTop: 3 },
  status: { color: colors.textMuted, fontSize: 12, marginTop: 3 },
  statusDone: { color: colors.positive, fontSize: 12, fontWeight: "700", marginTop: 3 },
  tick: { borderWidth: 1, borderColor: colors.aquaDim, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  tickOn: { backgroundColor: colors.positive, borderColor: colors.positive },
  tickText: { color: colors.aqua, fontSize: 13, fontWeight: "800" },
  tickTextOn: { color: "#06261f" },
  footnote: { color: colors.textMuted, fontSize: 11.5, marginTop: 10, lineHeight: 16 },
});

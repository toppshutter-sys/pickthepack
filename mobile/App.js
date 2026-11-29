import React, { useEffect, useRef, useState } from "react";
import { StyleSheet, StatusBar, View, Animated, Easing } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { LinearGradient } from "expo-linear-gradient";
import { setAudioModeAsync } from "expo-audio";
import CopyrightGate from "./src/components/CopyrightGate";
import ToastHost from "./src/components/ToastHost";
import HomeScreen from "./src/screens/HomeScreen";
import LobbyScreen from "./src/screens/LobbyScreen";
import GameScreen from "./src/screens/GameScreen";
import { emitWithAck } from "./src/socket";
import { notify } from "./src/confirm";
import { gradients } from "./src/theme";

/**
 * Two soft, slowly drifting light blobs behind everything — a warm sun
 * glow and a cool aqua glow, like sunlight moving on lagoon water. Purely
 * ambient (pointerEvents="none") so it never interferes with taps; gives
 * the app a bit of life even on static screens like the home form.
 */
function AmbientGlow() {
  const driftA = useRef(new Animated.Value(0)).current;
  const driftB = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loopA = Animated.loop(
      Animated.sequence([
        Animated.timing(driftA, { toValue: 1, duration: 9000, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(driftA, { toValue: 0, duration: 9000, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
      ])
    );
    const loopB = Animated.loop(
      Animated.sequence([
        Animated.timing(driftB, { toValue: 1, duration: 13000, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(driftB, { toValue: 0, duration: 13000, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
      ])
    );
    loopA.start();
    loopB.start();
    return () => {
      loopA.stop();
      loopB.stop();
    };
  }, []);

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      <Animated.View
        style={[
          styles.blobSun,
          {
            transform: [
              { translateX: driftA.interpolate({ inputRange: [0, 1], outputRange: [0, -30] }) },
              { translateY: driftA.interpolate({ inputRange: [0, 1], outputRange: [0, 35] }) },
            ],
          },
        ]}
      >
        <LinearGradient colors={["rgba(245,167,90,0.24)", "rgba(245,167,90,0)"]} style={StyleSheet.absoluteFill} />
      </Animated.View>
      <Animated.View
        style={[
          styles.blobAqua,
          {
            transform: [
              { translateX: driftB.interpolate({ inputRange: [0, 1], outputRange: [0, 25] }) },
              { translateY: driftB.interpolate({ inputRange: [0, 1], outputRange: [0, -30] }) },
            ],
          },
        ]}
      >
        <LinearGradient colors={["rgba(94,231,208,0.20)", "rgba(94,231,208,0)"]} style={StyleSheet.absoluteFill} />
      </Animated.View>
    </View>
  );
}

/**
 * Mid-hand updates from the server leave out the activity log and round
 * history to save bandwidth (they only change between hands, and are only
 * shown between hands) — keep the copies we already have for this room.
 * Every lobby / round-over update carries them in full again.
 */
function mergeRoomState(prev, next) {
  const sameRoom = prev && prev.code === next.code;
  return {
    ...next,
    log: next.log !== undefined ? next.log : sameRoom ? prev.log : [],
    history: next.history !== undefined ? next.history : sameRoom ? prev.history : [],
  };
}

export default function App() {
  // Gates the whole app behind an explicit tap on first load each launch —
  // nothing else (HomeScreen, a session, sockets) mounts until this is
  // dismissed. Deliberately not persisted (AsyncStorage/localStorage): the
  // notice is meant to be seen every time someone connects, not just once
  // ever.
  const [entered, setEntered] = useState(false);
  const [session, setSession] = useState(null); // { socket, code, playerName, seatToken, serverUrl }
  const [roomState, setRoomState] = useState(null);

  // expo-audio never configures the native audio session on its own — left
  // unset, iOS's AVAudioSession stays at its bare default, which respects
  // the hardware silent/mute switch, so every sound effect would silently
  // do nothing on a muted phone even though the code is otherwise correct
  // (this doesn't exist on web, which is why it wouldn't show up there).
  // One explicit call here, app-wide, fixes it for every sound effect.
  useEffect(() => {
    setAudioModeAsync({ playsInSilentMode: true }).catch(() => {
      // Sound is a nice-to-have — never let audio-session setup block the app.
    });
  }, []);

  useEffect(() => {
    if (!session) return;
    const { socket, code, playerName, seatToken } = session;

    function onRoomState(state) {
      setRoomState((prev) => mergeRoomState(prev, state));
    }
    function onGameError(payload) {
      // Surfaced via console for now; screens show their own inline errors
      // for actions they trigger directly.
      console.warn("game-error:", payload.error);
    }
    function onDisconnect() {
      console.warn("Disconnected from server.");
    }
    // Sent when this player's net can no longer cover the table's ante —
    // they're removed server-side right before the next deal, before any
    // ordinary room-state update would reach them (they're already gone
    // from room.players by then), so the server tells them directly.
    function onBooted(payload) {
      notify("You're out", payload && payload.reason ? payload.reason : "Your balance can't cover this table's ante anymore.");
      handleLeaveRoom();
    }
    // The socket is always already connected by the time this effect
    // attaches (HomeScreen awaited that itself before handing off a
    // session), so any "connect" event THIS listener observes is by
    // definition a reconnect — dropped wifi, a backgrounded tab/app
    // resuming, etc. — not the initial connection, which already happened
    // before this listener existed. Socket.IO hands a reconnect a
    // brand-new socket id, so without re-announcing ourselves the server
    // has no idea this connection belongs to our seat, and we'd silently
    // stop receiving this room's updates, frozen on whatever screen we
    // were last on.
    function onConnect() {
      emitWithAck(socket, "rejoin-room", { code, playerName, seatToken }).catch((e) => {
        console.warn("Could not reclaim seat after reconnect:", e.message);
      });
    }

    socket.on("room-state", onRoomState);
    socket.on("game-error", onGameError);
    socket.on("disconnect", onDisconnect);
    socket.on("connect", onConnect);
    socket.on("booted", onBooted);

    return () => {
      socket.off("room-state", onRoomState);
      socket.off("game-error", onGameError);
      socket.off("disconnect", onDisconnect);
      socket.off("connect", onConnect);
      socket.off("booted", onBooted);
    };
  }, [session]);

  function handleEnterRoom({ socket, code, playerName, seatToken, serverUrl, initialRoomState }) {
    setSession({ socket, code, playerName, seatToken, serverUrl });
    if (initialRoomState) setRoomState(initialRoomState);
  }

  function handleLeaveRoom() {
    setSession(null);
    setRoomState(null);
  }

  let content;
  if (!entered) {
    content = <CopyrightGate onEnter={() => setEntered(true)} />;
  } else if (!session || !roomState) {
    content = <HomeScreen onEnterRoom={handleEnterRoom} />;
  } else if (roomState.status === "lobby") {
    content = <LobbyScreen socket={session.socket} roomState={roomState} code={session.code} onLeaveRoom={handleLeaveRoom} />;
  } else {
    content = <GameScreen socket={session.socket} roomState={roomState} code={session.code} onLeaveRoom={handleLeaveRoom} />;
  }

  return (
    <SafeAreaProvider>
      <LinearGradient colors={gradients.background} locations={gradients.backgroundLocations} style={styles.safe}>
        <AmbientGlow />
        <SafeAreaView style={styles.safe}>
          <StatusBar barStyle="light-content" />
          {content}
        </SafeAreaView>
        {/* Floating above everything, regardless of which screen is active
            or how far it's scrolled — see ToastHost's own doc comment. */}
        <ToastHost />
      </LinearGradient>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  // overflow: "hidden" is load-bearing on web — the ambient glow blobs
  // below are deliberately positioned partly off-screen (negative
  // top/right/bottom/left) to peek in from the edges, and without clipping
  // here that extends the actual page's scrollable width/height rather
  // than just being cropped from view.
  safe: { flex: 1, overflow: "hidden" },
  blobSun: {
    position: "absolute",
    top: -60,
    right: -80,
    width: 340,
    height: 340,
    borderRadius: 170,
    overflow: "hidden",
  },
  blobAqua: {
    position: "absolute",
    bottom: -40,
    left: -90,
    width: 300,
    height: 300,
    borderRadius: 150,
    overflow: "hidden",
  },
});

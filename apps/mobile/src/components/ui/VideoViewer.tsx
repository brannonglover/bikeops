import { useEffect } from "react";
import {
  Modal,
  View,
  TouchableOpacity,
  StyleSheet,
  StatusBar,
  Dimensions,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useVideoPlayer, VideoView } from "expo-video";
import { colors, spacing } from "@/lib/theme";
import { useCallInProgress } from "@/lib/CallContext";

const { width: SCREEN_W, height: SCREEN_H } = Dimensions.get("window");

interface VideoViewerProps {
  uri: string | null;
  onClose: () => void;
}

/**
 * The player is only created while a video is open and no call is in
 * progress. An expo-video player reconfigures the shared audio session as it
 * plays, pauses or mutes — to .playback, which cuts a call's microphone — so
 * none may exist while a call owns the session. A call that starts while a
 * video is open closes it.
 */
export function VideoViewer({ uri, onClose }: VideoViewerProps) {
  const callInProgress = useCallInProgress();
  const open = !!uri && !callInProgress;

  useEffect(() => {
    if (uri && callInProgress) onClose();
  }, [uri, callInProgress, onClose]);

  return (
    <Modal
      visible={open}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <StatusBar barStyle="light-content" />
        <TouchableOpacity
          onPress={onClose}
          style={styles.closeButton}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
        >
          <Ionicons name="close" size={28} color={colors.white} />
        </TouchableOpacity>
        {open && uri ? <VideoPlayback uri={uri} /> : null}
      </View>
    </Modal>
  );
}

function VideoPlayback({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
    p.play();
  });

  return (
    <VideoView
      player={player}
      style={styles.video}
      allowsFullscreen
      nativeControls
      contentFit="contain"
    />
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.92)",
    justifyContent: "center",
    alignItems: "center",
  },
  closeButton: {
    position: "absolute",
    top: spacing[16],
    right: spacing[4],
    zIndex: 10,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "rgba(255,255,255,0.15)",
    justifyContent: "center",
    alignItems: "center",
  },
  video: {
    width: SCREEN_W,
    height: SCREEN_H * 0.75,
  },
});

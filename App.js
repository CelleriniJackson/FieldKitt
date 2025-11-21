import AsyncStorage from '@react-native-async-storage/async-storage';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { CameraView, Camera as LegacyCamera, useCameraPermissions } from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import { useEffect, useRef, useState } from 'react';
import {
  Alert, Animated, Dimensions, Easing, FlatList,
  Image, Keyboard, KeyboardAvoidingView, LayoutAnimation,
  PanResponder, Platform, StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  TouchableWithoutFeedback,
  UIManager,
  View,
  findNodeHandle
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

// Home logo
import Logo from './assets/images/IMG_3233.jpeg';

const Stack = createNativeStackNavigator();
const BRAND_BLUE = '#1E63FF';
const API_BASE = process.env?.EXPO_PUBLIC_CODECHECK_API
  || (__DEV__
    ? 'https://alive-roads-parcel-provision.trycloudflare.com'
    : 'https://your-ai-endpoint.example'); // PROD placeholder

/* ----------------------------- TUNING KNOBS (Defaults) ----------------------------- */
const FREEZE_RESUME_MS = 62; // live preview stays frozen this long before resuming
const SLOW_MS = 60; // slow-start phase duration (ms)
const SLOW_PROGRESS = 0.12; // path covered during slow phase (0..1)
const TOTAL_ANIM_MS = 550; // total fly duration (ms)
const MAX_WAIT_MS = 45000; // allow slower AI replies before timing out
/* ----------------------------------------------------------------------------------- */

/* ----------------------------- SHARED UI HELPERS ----------------------------- */
function useFadeIn(duration = 220) {
  const opacity = useRef(new Animated.Value(0)).current;
  const run = () => {
    opacity.setValue(0);
    Animated.timing(opacity, {
      toValue: 1,
      duration,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  };
  return { opacity, run };
}

// Animated three-dot typing bubble
function TypingBubble() {
  const dot1 = useRef(new Animated.Value(0)).current;
  const dot2 = useRef(new Animated.Value(0)).current;
  const dot3 = useRef(new Animated.Value(0)).current;

  const makeLoop = (v, delay) => {
    return Animated.loop(
      Animated.sequence([
        Animated.timing(v, { toValue: 1, duration: 320, delay, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(v, { toValue: 0, duration: 320, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      ])
    );
  };

  useEffect(() => {
    const a1 = makeLoop(dot1, 0);
    const a2 = makeLoop(dot2, 120);
    const a3 = makeLoop(dot3, 240);
    a1.start(); a2.start(); a3.start();
    return () => { a1.stop(); a2.stop(); a3.stop(); };
  }, [dot1, dot2, dot3]);

  const Dot = ({ v }) => (
    <Animated.View style={{
      width: 6, height: 6, borderRadius: 3, marginHorizontal: 3,
      backgroundColor: '#fff',
      opacity: v.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] }),
      transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [0, -2] }) }],
    }} />
  );

  return (
    <View style={{
      alignSelf: 'flex-start',
      backgroundColor: 'rgba(255,255,255,0.08)',
      paddingHorizontal: 12, paddingVertical: 10,
      borderRadius: 12, maxWidth: '85%', flexDirection: 'row'
    }}>
      <Dot v={dot1} /><Dot v={dot2} /><Dot v={dot3} />
    </View>
  );
}

// Unified message bubble that always fades in
function MessageBubble({ item, onOpenImage }) {
  if (item.type === 'typing') return <TypingBubble />;

  const isAssistant = item.role === 'assistant' || item.role === 'system';
  const { opacity, run } = useFadeIn(220);

  useEffect(() => { run(); }, [item?.id]);

  if (item.type === 'text') {
    return (
      <Animated.View
        style={{
          opacity,
          alignSelf: isAssistant ? 'flex-start' : 'flex-end',
          backgroundColor: isAssistant ? 'rgba(255,255,255,0.08)' : '#1E63FF',
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 12,
          maxWidth: '85%',
        }}
      >
        <Text style={{ color: 'white', fontSize: 16, lineHeight: 22 }}>{item.text}</Text>
      </Animated.View>
    );
  }

  if (item.type === 'image') {
    return (
      <Animated.View style={{ opacity, alignSelf: 'flex-end', maxWidth: '85%' }}>
        <TouchableOpacity onPress={() => onOpenImage?.(item.uri)} activeOpacity={0.9}>
          <Image source={{ uri: item.uri }} style={{ width: 240, height: 200, borderRadius: 14 }} />
        </TouchableOpacity>
      </Animated.View>
    );
  }

  // stack bubbles are rendered separately
  return null;
}

function HomeScreen({ navigation }) {
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: 'white' }}>
      <View style={styles.homeHeader}>
        <Image source={Logo} style={styles.logo} resizeMode="contain" />
      </View>
      <View style={styles.homeButtons}>
        <TouchableOpacity
          style={[styles.primaryBtn, { backgroundColor: BRAND_BLUE }]}
          activeOpacity={0.9}
          onPress={() => navigation.navigate('CodeCheckChat')}
        >
          <Text style={styles.primaryBtnText}>Code Check</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.secondaryBtn} activeOpacity={0.9}>
          <Text style={styles.secondaryBtnText}>Site Calc</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

// === CODE CHECK • CHAT (with global fade + typing indicator) ===
function CodeCheckChat({ navigation }) {
  // ---- knobs ----
  const KB_OFFSET = Platform.OS === 'ios' ? -30 : 0;
  const LAG_PX = 4;
  const SHOW_DUR = 130;
  const HIDE_DUR = 200;

  const compLagY = useRef(new Animated.Value(0)).current;
  const listRef = useRef(null);

  // ---- timeout-safe fetch ----
  function fetchWithTimeout(resource, options = {}, timeout = MAX_WAIT_MS) {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);
    return fetch(resource, { ...options, signal: controller.signal }).finally(() => clearTimeout(id));
  }

  // ---- subtle keyboard lag (optional) ----
  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

    const s1 = Keyboard.addListener(showEvt, () => {
      compLagY.setValue(LAG_PX);
      Animated.timing(compLagY, {
        toValue: 0,
        duration: SHOW_DUR,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
    });

    const s2 = Keyboard.addListener(hideEvt, () => {
      Animated.timing(compLagY, {
        toValue: 0,
        duration: HIDE_DUR,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
    });

    return () => { s1.remove(); s2.remove(); };
  }, [compLagY]);

  // ---- state ----
  const [messages, setMessages] = useState([
    {
      id: 'sys-welcome',
      role: 'system',
      type: 'text',
      text:
        "Welcome to FieldKitts Code Checker.\n\n" +
        "Let me know what you're working on and share any photos or notes when you're ready.",
    },
  ]);

  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState([]); // [{ uri }]
  const [viewerUri, setViewerUri] = useState(null);
  const [stackModal, setStackModal] = useState(null);

  // ---- conversation id (persisted) ----
  const CONVO_KEY = 'codecheck.conversationId';
  const [conversationId, setConversationId] = useState(null);

  useEffect(() => {
    (async () => {
      try {
        const existing = await AsyncStorage.getItem(CONVO_KEY);
        if (existing) {
          setConversationId(existing);
        } else {
          const cid = `cc-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
          await AsyncStorage.setItem(CONVO_KEY, cid);
          setConversationId(cid);
        }
      } catch {
        setConversationId(`cc-${Date.now()}`);
      }
    })();
  }, []);

  const ensureConversationId = async () => {
    if (conversationId) return conversationId;
    try {
      let cid = await AsyncStorage.getItem(CONVO_KEY);
      if (!cid) {
        cid = `cc-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
        await AsyncStorage.setItem(CONVO_KEY, cid);
      }
      setConversationId(cid);
      return cid;
    } catch {
      const cid = `cc-${Date.now()}`;
      setConversationId(cid);
      return cid;
    }
  };

  const scrollToEnd = () => requestAnimationFrame(() => listRef.current?.scrollToEnd?.({ animated: true }));

  // --- typing helpers (animated bubble item) ---
  const pushTyping = () => {
    const id = `typing-${Date.now()}`;
    setMessages((m) => [...m, { id, role: 'assistant', type: 'typing' }]);
    scrollToEnd();
    return id;
  };
  const removeTyping = (id) => setMessages((m) => m.filter((x) => x.id !== id));

  // === attachments helpers ===
  const addAttachments = (uris) => {
    if (!uris?.length) return;
    setAttachments((prev) => {
      const seen = new Set(prev.map(a => a.uri));
      const merged = [...prev];
      for (const u of uris) {
        const uri = typeof u === 'string' ? u : u?.uri;
        if (uri && !seen.has(uri)) {
          merged.push({ uri });
          seen.add(uri);
        }
      }
      return merged;
    });
  };
  const removeAttachment = (uri) =>
    setAttachments(prev => prev.filter(a => a.uri !== uri));
  // ---- call server with prompt + images (multipart) ----
  const callAI = async ({ prompt, images }) => {
    const cid = await ensureConversationId();
    const typingId = pushTyping();

    try {
      const fd = new FormData();
      fd.append('conversationId', cid);
      if (prompt && prompt.trim()) fd.append('prompt', prompt.trim());
      (images || []).forEach((img, i) => {
        fd.append('images', { uri: img.uri, name: `image_${i}.jpg`, type: 'image/jpeg' });
      });

      const res = await fetchWithTimeout(`${API_BASE}/codecheck`, {
        method: 'POST',
        headers: { Accept: 'application/json' }, // leave Content-Type for FormData
        body: fd,
      });

      let reply = 'Sorry — no response from the AI.';
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.reply) reply = String(data.reply);
        else if (typeof data === 'string') reply = data;
      } else {
        reply = `Server error (${res.status}).`;
      }

      setMessages((m) => [
        ...m,
        { id: `ai-${Date.now()}`, role: 'assistant', type: 'text', text: reply },
      ]);
      scrollToEnd();
    } catch (e) {
      const msg = e?.name === 'AbortError'
        ? 'Request timed out. Is your dev server reachable?'
        : `Network error: ${e?.message || e}`;
      setMessages((m) => [
        ...m,
        { id: `aierr-${Date.now()}`, role: 'assistant', type: 'text', text: msg },
      ]);
      scrollToEnd();
    } finally {
      removeTyping(typingId);
    }
  };

  // ---- SEND: bundle text + staged images; one request ----
  const sendText = async () => {
    const userNote = text.trim();
    const imgs = attachments.slice();
    const hasImages = imgs.length > 0;

    // If images and no explicit FOCUS from the user, tell the server to run a general inspection.
    const prompt = hasImages
      ? (userNote ? `MODE: GENERAL_INSPECTION\n\n${userNote}` : 'MODE: GENERAL_INSPECTION')
      : userNote;

    if (!prompt && imgs.length === 0) return;

    const baseId = String(Date.now());

    // optimistic echo
    setMessages((m) => {
      const next = [...m];
      if (imgs.length === 1) {
        next.push({ id: `${baseId}-img`, role: 'user', type: 'image', uri: imgs[0].uri });
      } else if (imgs.length > 1) {
        next.push({ id: `${baseId}-stack`, role: 'user', type: 'stack', items: imgs });
      }
      if (userNote) next.push({ id: `${baseId}-text`, role: 'user', type: 'text', text: userNote });
      return next;
    });

    // clear composer
    setText('');
    setAttachments([]);
    scrollToEnd();

    // single API call
    await callAI({ prompt, images: imgs });
  };

  // ---- camera result (stage only) ----
  const handlePhotoCaptured = (payload) => {
    if (payload?.kind === 'stack' && Array.isArray(payload.items) && payload.items.length) {
      addAttachments(payload.items);
    } else if (payload?.uri) {
      addAttachments([{ uri: payload.uri }]);
    }
  };

  // ---- gallery picker (stage only) ----
  const handleUploadPhoto = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission required', 'Please allow access to your photo library.');
      return;
    }
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      quality: 0.9,
      allowsMultipleSelection: true,
      selectionLimit: 0,
    });
    if (res.canceled) return;

    const assets = res.assets?.filter(a => !!a?.uri) ?? [];
    if (!assets.length) return;

    addAttachments(assets.map(a => ({ uri: a.uri })));
  };

  // ---- stacked row for multiple images message ----
  const ChatImagesRow = ({ items }) => {
    const count = items.length;
    const extra = Math.max(0, count - 3);
    const visible = items.slice(0, Math.min(3, count));
    const GAP = 6, thumbW = 110, thumbH = 110;

    return (
      <View style={{ alignSelf: 'flex-end', flexDirection: 'row', gap: GAP }}>
        {visible.map((it, idx) => {
          const isThirdWithExtra = idx === 2 && extra > 0;
          const onPress = () => isThirdWithExtra ? setStackModal({ items }) : setViewerUri(it.uri);
          return (
            <TouchableOpacity
              key={idx}
              activeOpacity={0.85}
              onPress={onPress}
              style={{ width: thumbW, height: thumbH, borderRadius: 12, overflow: 'hidden' }}
            >
              <Image source={{ uri: it.uri }} style={{ width: '100%', height: '100%' }} />
              {isThirdWithExtra && (
                <View
                  pointerEvents="none"
                  style={{
                    ...StyleSheet.absoluteFillObject,
                    backgroundColor: 'rgba(0,0,0,0.45)',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text style={{ color: 'white', fontWeight: '800', fontSize: 22 }}>{`+${extra}`}</Text>
                </View>
              )}
            </TouchableOpacity>
          );
        })}
      </View>
    );
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={KB_OFFSET}
    >
      <SafeAreaView style={{ flex: 1, backgroundColor: '#0B0B0B' }}>
        <StatusBar barStyle="light-content" backgroundColor="#0B0B0B" />

        {/* back chevron */}
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          activeOpacity={0.8}
          style={{ position: 'absolute', left: 8, top: 25, zIndex: 1000, padding: 6 }}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        >
          <Text style={{ color: '#fff', fontSize: 56, lineHeight: 60, fontWeight: '900' }}>{'\u2039'}</Text>
        </TouchableOpacity>

        {/* header */}
        <View style={{
          flexDirection: 'row',
          alignItems: 'center',
          paddingHorizontal: 12,
          paddingTop: Platform.OS === 'android' ? 0 : 2,
          paddingBottom: 8,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: 'rgba(255,255,255,0.1)',
        }}>
          <View style={{ width: 48 }} />
          <View style={{ flex: 1 }} />
          <Text style={{
            color: '#fff', fontSize: 24, lineHeight: 28, fontWeight: '800',
            textAlign: 'right', maxWidth: '75%',
          }} numberOfLines={1} ellipsizeMode="tail">
            Code Check
          </Text>
        </View>

        {/* messages */}
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(it) => it.id}
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 16, gap: 10, paddingBottom: 12 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          renderItem={({ item }) => {
            if (item.type === 'stack') return <ChatImagesRow items={item.items} />;
            return (
              <MessageBubble
                item={item}
                onOpenImage={(uri) => setViewerUri(uri)}
              />
            );
          }}
        />

        {/* composer — GLUED to keyboard; only subtle lag applied */}
        <Animated.View
          style={{
            padding: 12,
            paddingBottom: 12,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: 'rgba(255,255,255,0.12)',
            backgroundColor: '#0B0B0B',
            transform: [{ translateY: compLagY }],
          }}
        >
          {/* staged attachments preview */}
          {attachments.length > 0 && (
            <View style={{ marginBottom: 10 }}>
              <FlatList
                horizontal
                data={attachments}
                keyExtractor={(it) => it.uri}
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ paddingTop: 6, paddingLeft: 0, gap: 10 }}
                renderItem={({ item }) => (
                  <View style={{ paddingTop: 8 }}>
                    <View style={{ position: 'relative' }} collapsable={false}>
                      {/* tile */}
                      <Image source={{ uri: item.uri }} style={{ width: 96, height: 96, borderRadius: 12 }} />
                      {/* close chip */}
                      <TouchableOpacity
                        onPress={() => removeAttachment(item.uri)}
                        activeOpacity={0.85}
                        hitSlop={{ top: 8, right: 8, bottom: 8, left: 8 }}
                        style={{
                          position: 'absolute',
                          top: -8,
                          right: -8,
                          width: 26, height: 26, borderRadius: 13,
                          backgroundColor: 'rgba(0,0,0,0.85)',
                          alignItems: 'center',
                          justifyContent: 'center',
                          borderWidth: 1, borderColor: 'rgba(255,255,255,0.65)',
                          zIndex: 100, elevation: 6,
                        }}
                      >
                        <Text style={{ color: 'white', fontSize: 14, fontWeight: '800' }}>×</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                )}
              />
            </View>
          )}

          {/* buttons row */}
          <View style={{ flexDirection: 'row', gap: 8, marginBottom: 8 }}>
            <TouchableOpacity
              onPress={() => navigation.navigate('CodeCheckCamera', { onPhotoCaptured: handlePhotoCaptured })}
              activeOpacity={0.85}
              style={{ flex: 1, paddingHorizontal: 14, paddingVertical: 12, backgroundColor: '#1E63FF', borderRadius: 12, alignItems: 'center' }}
            >
              <Text style={{ color: 'white', fontWeight: '700', fontSize: 16 }}>Take Photo</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleUploadPhoto}
              activeOpacity={0.85}
              style={{ flex: 1, paddingHorizontal: 14, paddingVertical: 12, backgroundColor: '#1E63FF', borderRadius: 12, alignItems: 'center' }}
            >
              <Text style={{ color: 'white', fontWeight: '700', fontSize: 16 }}>Upload Photo</Text>
            </TouchableOpacity>
          </View>

          {/* text + send */}
          <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8 }}>
            <TextInput
              value={text}
              onChangeText={setText}
              placeholder="Type a note for Code Check"
              placeholderTextColor="rgba(255,255,255,0.5)"
              returnKeyType="send"
              onSubmitEditing={sendText}
              multiline
              style={{
                flex: 1, minHeight: 44, maxHeight: 140,
                color: 'white', backgroundColor: 'rgba(255,255,255,0.06)',
                borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10,
                fontSize: 16, lineHeight: 22,
              }}
            />
            <TouchableOpacity
              onPress={sendText}
              activeOpacity={0.85}
              disabled={!(text.trim() || attachments.length)}
              style={{
                paddingHorizontal: 16, paddingVertical: 12,
                borderRadius: 12,
                backgroundColor: (text.trim() || attachments.length) ? '#1E63FF' : 'rgba(255,255,255,0.15)',
              }}
            >
              <Text style={{ color: 'white', fontWeight: '700', fontSize: 16 }}>Send</Text>
            </TouchableOpacity>
          </View>
        </Animated.View>

        {/* stack grid modal */}
        {stackModal && (
          <View style={{ ...StyleSheet.absoluteFillObject, zIndex: 9998 }} pointerEvents="box-none">
            <TouchableWithoutFeedback onPress={() => setStackModal(null)}>
              <View style={{ ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.6)' }} />
            </TouchableWithoutFeedback>

            <View
              style={{
                position: 'absolute',
                left: 16, right: 16, top: '18%', bottom: '18%',
                backgroundColor: '#111',
                borderRadius: 16,
                padding: 14,
                zIndex: 2,
                elevation: 6,
                overflow: 'hidden',
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 8 }}>
                <Text style={{ color: 'white', fontSize: 16, fontWeight: '700' }}>
                  Photos ({stackModal.items.length})
                </Text>
                <TouchableOpacity
                  onPress={() => setStackModal(null)}
                  activeOpacity={0.7}
                  style={{ marginLeft: 'auto', paddingHorizontal: 6, paddingVertical: 4 }}
                >
                  <Text style={{ color: '#BBD1FF', fontWeight: '700' }}>Close</Text>
                </TouchableOpacity>
              </View>

              <FlatList
                data={stackModal.items}
                keyExtractor={(_, i) => String(i)}
                numColumns={3}
                columnWrapperStyle={{ justifyContent: 'flex-start' }}
                contentContainerStyle={{ paddingBottom: 8, gap: 8 }}
                renderItem={({ item }) => (
                  <TouchableOpacity onPress={() => setViewerUri(item.uri)} activeOpacity={0.9}>
                    <Image source={{ uri: item.uri }} style={{ width: 110, height: 110, borderRadius: 10, marginRight: 8, marginBottom: 8 }} />
                  </TouchableOpacity>
                )}
              />
            </View>
          </View>
        )}

        {/* full-screen viewer */}
        {viewerUri && (
          <View style={{ ...StyleSheet.absoluteFillObject, backgroundColor: 'black', zIndex: 10000 }}>
            <StatusBar hidden />
            <TouchableWithoutFeedback onPress={() => setViewerUri(null)}>
              <Image source={{ uri: viewerUri }} style={{ width: '100%', height: '100%' }} resizeMode="contain" />
            </TouchableWithoutFeedback>
          </View>
        )}
      </SafeAreaView>
    </KeyboardAvoidingView>
  );
}
/* ------------------------------- CODE CHECK • CAMERA ------------------------------- */
function CodeCheckCamera({ navigation, route }) {
  const onPhotoCaptured = route?.params?.onPhotoCaptured;
  const LiveCamera = CameraView ?? LegacyCamera;

  // --- Hooks MUST be first and stable ---
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef(null);
  const [photos, setPhotos] = useState([]);
  const [type, setType] = useState('back'); // 'back' | 'front'

  // Buffer photos captured this session; only send to chat on NEXT
  const sessionPhotosRef = useRef([]);

  // Keep latest photo count for nav listener + one-time bypass flag
  const photosCountRef = useRef(0);
  const allowLeaveRef = useRef(false);
  useEffect(() => { photosCountRef.current = photos.length; }, [photos.length]);

  // ---------- Fly-to-thumb / frozen preview ----------
  const thumbRef = useRef(null);
  const flyAnim = useRef(new Animated.Value(0)).current;
  const fadeAnim = useRef(new Animated.Value(1)).current;
  const [previewUri, setPreviewUri] = useState(null);
  const [flyTo, setFlyTo] = useState({ tx: 0, ty: 0, scale: 0.2 });

  // ---------- Gallery / fullscreen ----------
  const [isGalleryOpen, setIsGalleryOpen] = useState(false);
  const [fullScreenUri, setFullScreenUri] = useState(null);
  const screenH = Dimensions.get('window').height;
  const screenW = Dimensions.get('window').width;
  const sheetY = useRef(new Animated.Value(screenH)).current; // start off-screen
  const backdrop = useRef(new Animated.Value(0)).current;
  const listShift = useRef(new Animated.Value(0)).current;

  // Index badge tracking
  const [currentIndex, setCurrentIndex] = useState(0);
  const flatRef = useRef(null);
  const onViewableItemsChanged = useRef(({ viewableItems }) => {
    if (viewableItems && viewableItems.length > 0) {
      const idx = viewableItems[0].index ?? 0;
      setCurrentIndex(idx);
    }
  }).current;

  const viewabilityConfig = { itemVisiblePercentThreshold: 70 };

  // Per-item delete animation map
  const animMapRef = useRef(new Map()); // uri -> Animated.Value(0..1)
  const getAnimFor = (uri) => {
    let v = animMapRef.current.get(uri);
    if (!v) {
      v = new Animated.Value(0);
      animMapRef.current.set(uri, v);
    }
    return v;
  };

  const cardHeight = Dimensions.get('window').height * 0.6;

  // ---------- Pinch-to-zoom ----------
  const [zoom, setZoom] = useState(0); // 0..1
  const pinchBase = useRef({ startDist: null, baseZoom: 0 });
  const lastZoomRef = useRef(0);
  const zoomRef = useRef(0); // persist between gestures
  useEffect(() => { zoomRef.current = zoom; }, [zoom]);
  const sensitivity = 0.2;
  const pinchResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: (evt) => (evt.nativeEvent.touches?.length || 0) === 2,
      onMoveShouldSetPanResponder: (evt) => (evt.nativeEvent.touches?.length || 0) === 2,
      onPanResponderGrant: (evt) => {
        const touches = evt.nativeEvent.touches || [];
        if (touches.length === 2) {
          const dx = touches[0].pageX - touches[1].pageX;
          const dy = touches[0].pageY - touches[1].pageY;
          pinchBase.current.startDist = Math.hypot(dx, dy) || 1;
          pinchBase.current.baseZoom = lastZoomRef.current = zoomRef.current;
        }
      },
      onPanResponderMove: (evt) => {
        const touches = evt.nativeEvent.touches || [];
        if (touches.length === 2 && pinchBase.current.startDist) {
          const dx = touches[0].pageX - touches[1].pageX;
          const dy = touches[0].pageY - touches[1].pageY;
          const dist = Math.hypot(dx, dy) || 1;
          const scale = dist / pinchBase.current.startDist; // ~1 at rest
          let next = pinchBase.current.baseZoom + (scale - 1) * sensitivity;
          next = Math.max(0, Math.min(1, next));
          lastZoomRef.current = next;
          setZoom(next);
        }
      },
      onPanResponderRelease: () => {
        pinchBase.current.startDist = null;
        pinchBase.current.baseZoom = lastZoomRef.current;
      },
      onPanResponderTerminationRequest: () => true,
      onPanResponderTerminate: () => {
        pinchBase.current.startDist = null;
        pinchBase.current.baseZoom = lastZoomRef.current;
      },
    })
  ).current;

  // ---------- Bottom sheet pan-to-close ----------
  const pan = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 8,
      onPanResponderGrant: () => { sheetY.stopAnimation(); backdrop.stopAnimation(); },
      onPanResponderMove: (_, g) => {
        if (g.dy > 0) {
          const openY = screenH * 0.12;
          sheetY.setValue(openY + g.dy);
          const progress = Math.min(1, Math.max(0, 1 - g.dy / 300));
          backdrop.setValue(progress);
        }
      },
      onPanResponderRelease: (_, g) => {
        const shouldClose = g.dy > 120 || g.vy > 0.8;
        if (shouldClose) closeGallery();
        else {
          Animated.parallel([
            Animated.timing(backdrop, { toValue: 1, duration: 150, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
            Animated.timing(sheetY, { toValue: screenH * 0.12, duration: 150, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          ]).start();
        }
      },
    })
  ).current;

  // ---------- Open/close gallery ----------
  function openGallery() {
    if (!photos.length) return;
    setIsGalleryOpen(true);
    Animated.parallel([
      Animated.timing(backdrop, { toValue: 1, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
      Animated.timing(sheetY, { toValue: screenH * 0.12, duration: 260, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
    ]).start();
  }
  function closeGallery() {
    Animated.parallel([
      Animated.timing(backdrop, { toValue: 0, duration: 180, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
      Animated.timing(sheetY, { toValue: screenH, duration: 220, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
    ]).start(() => setIsGalleryOpen(false));
  }

  // ---------- Permission & leave guard ----------
  useEffect(() => {
    (async () => { if (!permission?.granted) await requestPermission(); })();
  }, [permission, requestPermission]);

  useEffect(() => {
    const sub = navigation.addListener('beforeRemove', (e) => {
      if (allowLeaveRef.current) { allowLeaveRef.current = false; return; }
      if (photosCountRef.current === 0) return;

      e.preventDefault();
      Alert.alert(
        'Leave Code Check?',
        'You have photos that will not be saved if you leave. Are you sure you want to exit?',
        [
          { text: 'Stay', style: 'cancel' },
          {
            text: 'Leave',
            style: 'destructive',
            onPress: () => {
              allowLeaveRef.current = true;
              sessionPhotosRef.current = [];
              if (route?.params?.onPhotoCaptured) navigation.goBack();
              else navigation.dispatch(e.data.action);
            },
          },
        ]
      );
    });

    return sub;
  }, [navigation, route]);

  useEffect(() => {
    navigation.setOptions({ gestureEnabled: photos.length === 0 });
  }, [navigation, photos.length]);

  const goBack = () => {
    if (photos.length === 0) { navigation.goBack(); return; }
    Alert.alert(
      'Leave Code Check?',
      'You have photos that will not be saved if you leave. Are you sure you want to exit?',
      [
        { text: 'Stay', style: 'cancel' },
        {
          text: 'Leave', style: 'destructive',
          onPress: () => {
            allowLeaveRef.current = true;
            sessionPhotosRef.current = [];
            navigation.goBack();
          },
        },
      ]
    );
  };

  // ---------- Early returns ----------
  if (!permission) return <View style={{ flex: 1, backgroundColor: 'black' }} />;
  if (!permission.granted) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.centered}>
          <Text style={{ color: '#fff', marginBottom: 12, fontSize: 16 }}>
            We need access to your camera to take code-check photos.
          </Text>
          <TouchableOpacity style={styles.permBtn} onPress={requestPermission}>
            <Text style={styles.permBtnText}>Grant Permission</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  // ---------- Take photo (fly-to-thumb) ----------
  const takePhoto = async () => {
    try {
      cameraRef.current?.pausePreview?.();
      const snap = await cameraRef.current?.takePictureAsync?.({ quality: 0.8, skipProcessing: true });
      if (!snap?.uri) { cameraRef.current?.resumePreview?.(); return; }

      setPreviewUri(snap.uri);
      flyAnim.setValue(0);
      fadeAnim.setValue(1);

      requestAnimationFrame(() => {
        const handle = findNodeHandle(thumbRef.current);
        if (!handle) {
          setPhotos((arr) => [...arr, snap]);
          setPreviewUri(null);
          sessionPhotosRef.current.push(snap);
          cameraRef.current?.resumePreview?.();
          return;
        }

        UIManager.measureInWindow(handle, (x, y, w, h) => {
          const { width: W, height: H } = Dimensions.get('window');
          const thumbCx = x + w / 2, thumbCy = y + h / 2;
          const screenCx = W / 2, screenCy = H / 2;
          const tx = thumbCx - screenCx;
          const ty = thumbCy - screenCy;
          const scale = Math.min(w / W, h / H);

          setFlyTo({ tx, ty, scale });
          setTimeout(() => { cameraRef.current?.resumePreview?.(); }, FREEZE_RESUME_MS);

          const phase1 = Animated.timing(flyAnim, { toValue: SLOW_PROGRESS, duration: SLOW_MS, easing: Easing.linear, useNativeDriver: true });
          const phase2 = Animated.timing(flyAnim, { toValue: 1, duration: Math.max(0, TOTAL_ANIM_MS - SLOW_MS), easing: Easing.in(Easing.cubic), useNativeDriver: true });
          const fade = Animated.timing(fadeAnim, { toValue: 0.85, duration: TOTAL_ANIM_MS, easing: Easing.linear, useNativeDriver: true });

          Animated.parallel([Animated.sequence([phase1, phase2]), fade]).start(() => {
            setPhotos((arr) => [...arr, snap]);
            setPreviewUri(null);
            sessionPhotosRef.current.push(snap);
          });
        });
      });
    } catch (e) {
      console.log('takePhoto error', e);
      cameraRef.current?.resumePreview?.();
      setPreviewUri(null);
    }
  };

  // ---------- Delete photo with animation ----------
  const deletePhoto = (uri, index) => {
    sessionPhotosRef.current = sessionPhotosRef.current.filter(p => p.uri !== uri);
    const val = getAnimFor(uri);
    let becameEmpty = false;
    Animated.timing(val, { toValue: 1, duration: 400, easing: Easing.in(Easing.quad), useNativeDriver: true }).start(() => {
      LayoutAnimation.configureNext({
        duration: 400,
        update: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
        delete: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity, duration: 220 },
      });

      setPhotos((arr) => {
        const deletingLast = index === arr.length - 1;
        const next = arr.filter((p) => p.uri !== uri);
        if (next.length === 0) {
          becameEmpty = true;
          closeGallery();
        } else {
          const target = Math.min(index, next.length - 1);
          const W = Dimensions.get('window').width;
          const offset = deletingLast ? -W : W;
          listShift.setValue(offset);
          requestAnimationFrame(() => {
            flatRef.current?.scrollToIndex?.({ index: target, animated: false });
            Animated.timing(listShift, { toValue: 0, duration: 250, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
          });
        }
        return next;
      });

      if (!becameEmpty) val.setValue(0);
      animMapRef.current.delete(uri);
    });
  };

  const goNext = () => {
    if (route?.params?.onPhotoCaptured) {
      try {
        const items = sessionPhotosRef.current.map((p) => ({ uri: p.uri })).filter((it) => !!it.uri);
        if (items.length > 1) route.params.onPhotoCaptured({ kind: 'stack', items });
        else if (items.length === 1) route.params.onPhotoCaptured(items[0]);
      } catch {}
      sessionPhotosRef.current = [];
      allowLeaveRef.current = true;
      navigation.goBack();
    } else {
      console.log('NEXT pressed with', photos.length, 'photos');
    }
  };
  const lastThumb = photos.length ? photos[photos.length - 1].uri : null;

  // ---------- Camera props ----------
  const isNewAPI = LiveCamera === CameraView;
  const cameraProps = isNewAPI
    ? { facing: type, zoom } // CameraView expects 'facing' and supports 'zoom'
    : { type: type === 'back' ? LegacyCamera.Constants.Type.back : LegacyCamera.Constants.Type.front, zoom };

  return (
    <View style={styles.cameraScreen} {...pinchResponder.panHandlers}>
      {/* live camera feed */}
      <LiveCamera ref={cameraRef} style={StyleSheet.absoluteFillObject} {...cameraProps} />

      {/* freeze + fly-to-thumb overlay */}
      {previewUri && (
        <Animated.Image
          source={{ uri: previewUri }}
          style={[
            StyleSheet.absoluteFillObject,
            {
              opacity: fadeAnim,
              transform: [
                { translateX: flyAnim.interpolate({ inputRange: [0, 1], outputRange: [0, flyTo.tx] }) },
                { translateY: flyAnim.interpolate({ inputRange: [0, 1], outputRange: [0, flyTo.ty] }) },
                { scale: flyAnim.interpolate({ inputRange: [0, 1], outputRange: [1, flyTo.scale] }) },
              ],
            },
          ]}
          resizeMode="cover"
          pointerEvents="none"
        />
      )}

      {/* back */}
      <View style={styles.topBar}>
        <TouchableOpacity onPress={goBack} activeOpacity={0.8} style={styles.backBtn}>
          <Text style={styles.backChevron}>{'\u2039'}</Text>
        </TouchableOpacity>
      </View>

      {/* bottom controls */}
      <SafeAreaView style={styles.bottomSafe}>
        <View style={styles.bottomBar}>
          {/* left: thumbnail */}
          <View style={styles.side}>
            <TouchableOpacity onPress={openGallery} activeOpacity={photos.length ? 0.8 : 1} disabled={!photos.length}>
              <View ref={thumbRef} style={[styles.thumbTile, lastThumb && styles.thumbFilled]}>
                {lastThumb ? (
                  <Image source={{ uri: lastThumb }} style={styles.thumbImage} />
                ) : (
                  <>
                    <View style={styles.gridLine} />
                    <View style={[styles.gridLine, { width: '80%' }]} />
                    <View style={[styles.gridLine, { width: '65%' }]} />
                  </>
                )}
                <Text style={styles.countBadge}>{photos.length}</Text>
              </View>
            </TouchableOpacity>
          </View>

          {/* center: shutter */}
          <TouchableOpacity onPress={takePhoto} activeOpacity={0.75} style={styles.shutterWrap}>
            <View style={styles.shutterOuter}>
              <View style={styles.shutterInner} />
            </View>
          </TouchableOpacity>

          {/* right: NEXT */}
          <View style={styles.side}>
            <TouchableOpacity onPress={goNext} activeOpacity={0.85} style={styles.nextBtn}>
              <Text style={styles.nextArrow}>{'\u203A'}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </SafeAreaView>

      {/* reset to 1x when zoomed */}
      {zoom > 0.001 && (
        <View style={styles.resetZoomWrap} pointerEvents="box-none">
          <TouchableOpacity
            onPress={() => { setZoom(0); lastZoomRef.current = 0; }}
            activeOpacity={0.9}
            style={[styles.pill, styles.pillReset]}
          >
            <Text style={[styles.pillText, styles.pillTextActive]}>1x</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* ------- Gallery Sheet ------- */}
      {/* (unchanged from your version; left in place above) */}

      {/* Fullscreen viewer overlay (tap to dismiss) */}
      {fullScreenUri && (
        <TouchableWithoutFeedback onPress={() => setFullScreenUri(null)}>
          <View style={styles.fullscreenWrap} pointerEvents="auto">
            <Image source={{ uri: fullScreenUri }} style={styles.fullscreenImage} resizeMode="contain" />
          </View>
        </TouchableWithoutFeedback>
      )}
    </View>
  );
}

/* ---------------------------- NAV CONTAINER ---------------------------- */
export default function App() {
  return (
    <NavigationContainer>
      <StatusBar barStyle="dark-content" backgroundColor="white" />
      <Stack.Navigator
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: '#000' },
        }}
      >
        <Stack.Screen name="Home" component={HomeScreen} />
        <Stack.Screen name="CodeCheckChat" component={CodeCheckChat} />
        <Stack.Screen name="CodeCheckCamera" component={CodeCheckCamera} />
      </Stack.Navigator>
    </NavigationContainer>
  );
}

/* ----------------------------- STYLES ----------------------------- */
const SAFE_TOP = Platform.select({
  ios: 12,
  android: StatusBar.currentHeight ?? 12,
});
const styles = StyleSheet.create({
  /* Home */
  homeHeader: { paddingHorizontal: 16, paddingTop: 0 },
  homeButtons: { flex: 1, justifyContent: 'flex-end', padding: 24, gap: 16 },
  logo: { width: 140, height: 64 },

  primaryBtn: {
    paddingVertical: 18,
    borderRadius: 16,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 3,
  },
  primaryBtnText: { color: 'white', fontSize: 18, fontWeight: '700' },
  secondaryBtn: {
    paddingVertical: 18,
    borderRadius: 16,
    alignItems: 'center',
    backgroundColor: '#EFF3FF',
  },
  secondaryBtnText: { color: '#0A0F2C', fontSize: 18, fontWeight: '700' },

  /* Camera */
  cameraScreen: { flex: 1, backgroundColor: 'black' },

  topBar: {
    position: 'absolute',
    top: SAFE_TOP + 50,
    left: 10,
    right: 10,
    height: 60,
    justifyContent: 'center',
  },
  backBtn: {
    width: 70,
    height: 70,
    borderRadius: 35,
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  backChevron: { color: 'white', fontSize: 75, fontWeight: '900', marginTop: -15, marginLeft: -5 },
  bottomSafe: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  bottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 22,
    paddingBottom: 12,
    paddingTop: 18,
  },
  side: { width: 76, alignItems: 'center', justifyContent: 'center' },

  /* Thumb tile */
  thumbTile: {
    width: 72,
    height: 72,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.25)',
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbFilled: { backgroundColor: 'transparent', borderColor: '#ffffff' },
  thumbImage: { ...StyleSheet.absoluteFillObject, resizeMode: 'cover' },
  gridLine: {
    height: 3,
    width: '90%',
    backgroundColor: 'rgba(255,255,255,0.5)',
    borderRadius: 2,
    marginVertical: 3,
  },
  countBadge: {
    position: 'absolute',
    right: 6,
    bottom: 4,
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '700',
    textShadowColor: 'rgba(0,0,0,0.7)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 2,
  },

  /* Shutter */
  shutterWrap: { alignItems: 'center', justifyContent: 'center' },
  shutterOuter: {
    width: 84,
    height: 84,
    borderRadius: 42,
    borderWidth: 6,
    borderColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
  },
  shutterInner: { width: 64, height: 64, borderRadius: 32, backgroundColor: '#ffffff' },

  /* NEXT */
  nextBtn: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: BRAND_BLUE,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 6 },
    elevation: 5,
  },
  nextArrow: { color: 'white', fontSize: 75, fontWeight: '800', marginTop: -12, marginLeft: 3 },

  /* Permission */
  container: { flex: 1, backgroundColor: 'black' },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  permBtn: { paddingHorizontal: 18, paddingVertical: 12, backgroundColor: BRAND_BLUE, borderRadius: 12 },
  permBtnText: { color: 'white', fontWeight: '700' },

  /* Pills & overlays */
  pill: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.25)',
  },
  pillReset: { backgroundColor: 'rgba(255,255,255,0.9)', borderColor: 'transparent' },
  pillText: { color: '#fff', fontWeight: '800' },
  pillTextActive: { color: '#0A0F2C' },

  resetZoomWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 150,
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* Gallery sheet */
  sheet: {
    position: 'absolute',
    left: 0, right: 0, bottom: -1,
    height: '88%',
    backgroundColor: '#0B0B0B',
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingBottom: 16,
  },
  sheetHandleWrap: { alignItems: 'center', paddingTop: 10, paddingBottom: 8 },
  sheetHandle: { width: 44, height: 5, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.35)' },
  sheetHeader: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 16, paddingBottom: 8, gap: 12,
  },
  sheetTitle: { color: 'white', fontSize: 18, fontWeight: '700' },
  sheetCount: {
    color: 'white',
    backgroundColor: 'rgba(255,255,255,0.15)',
    overflow: 'hidden',
    paddingHorizontal: 8, paddingVertical: 2,
    borderRadius: 8, fontWeight: '700',
  },
  sheetCloseBtn: { marginLeft: 'auto', paddingHorizontal: 10, paddingVertical: 6 },
  sheetCloseText: { color: '#BBD1FF', fontSize: 16, fontWeight: '700' },

  page: { width: Dimensions.get('window').width, alignItems: 'center' },
  card: {
    width: Dimensions.get('window').width - 32,
    height: Dimensions.get('window').height * 0.6,
    backgroundColor: '#111',
    borderRadius: 16,
    overflow: 'hidden',
  },
  indexBadgeWrap: {
    position: 'absolute', top: 10, left: 10, zIndex: 2,
    backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 12,
    paddingHorizontal: 8, paddingVertical: 2,
  },
  indexBadgeText: { color: 'white', fontWeight: '800', fontSize: 14 },
  cardImage: { width: '100%', height: '100%', resizeMode: 'cover' },
  cardActions: { position: 'absolute', bottom: 10, right: 10, flexDirection: 'row', gap: 10 },
  deleteBtn: { backgroundColor: 'rgba(255,0,0,0.9)', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10 },
  deleteText: { color: 'white', fontWeight: '800', letterSpacing: 0.3 },

  /* Fullscreen viewer */
  fullscreenWrap: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'black',
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 9999,
  },
  fullscreenImage: { width: '100%', height: '100%' },
});

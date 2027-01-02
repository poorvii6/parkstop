import React, { useEffect, useState, useRef } from 'react';
import { Tabs, useRouter } from 'expo-router';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { SC, TF, ICON } from '../../constants/SpotterTheme';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { View, ActivityIndicator, Text, TouchableOpacity, Animated, Platform, Alert, AppState } from 'react-native';
import * as Haptics from 'expo-haptics';
import { registerForPushNotificationsAsync } from '../../services/notifications';
import { onRealtime } from '../../services/realtime';
import apiClient from '../../api/client';

export default function SpotterTabsLayout() {
  const router = useRouter();
  const [checkingAuth, setCheckingAuth] = useState(true);

  // Loud in-app new-booking banner state.
  const [banner, setBanner] = useState<{ title: string; sub: string } | null>(null);
  const slide = useRef(new Animated.Value(-140)).current;
  const hideTimer = useRef<any>(null);

  // Checkout-confirm gate: a finder tapped End Session and is waiting for THIS
  // owner to confirm the vehicle has left. Payment is locked on their side until
  // we confirm, so this banner is persistent (no auto-hide) and tappable.
  const [checkoutReq, setCheckoutReq] = useState<{ id: number; title: string; slot: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const slide2 = useRef(new Animated.Value(-140)).current;

  useEffect(() => {
    const checkRole = async () => {
      const role = await AsyncStorage.getItem('user_role');
      if (role?.toUpperCase() !== 'SPOTTER') {
        router.replace('/role-selection');
      } else {
        setCheckingAuth(false);
      }
    };
    checkRole();
  }, []);

  // #1 CLOSED-APP PUSH: register this spotter's device for push notifications so
  // the backend can reach them even when the app is closed. Previously ONLY the
  // finder registered, so spotters never had a push token saved — a booking that
  // arrived with the app closed was silently missed.
  useEffect(() => {
    if (!checkingAuth) {
      registerForPushNotificationsAsync().catch(() => {});
    }
  }, [checkingAuth]);

  const dismiss = () => {
    Animated.timing(slide, { toValue: -140, duration: 280, useNativeDriver: true }).start(() => setBanner(null));
  };

  // #2 LOUD IN-APP ALERT: while the app is OPEN, a new booking pops a banner at
  // the top + a strong haptic, tappable straight to Verify. Works on every
  // spotter tab because it lives in the layout.
  useEffect(() => {
    const showBanner = (payload: any) => {
      const price = payload?.total_price != null ? ` · ₹${payload.total_price}` : '';
      const spot = payload?.spot_title || payload?.spot?.title || 'a spot';
      setBanner({ title: 'New booking!', sub: `${spot}${price} · tap to verify` });
      try { Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success); } catch {}
      setTimeout(() => { try { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy); } catch {} }, 220);
      Animated.spring(slide, { toValue: 0, useNativeDriver: true, bounciness: 10, speed: 12 }).start();
      if (hideTimer.current) clearTimeout(hideTimer.current);
      hideTimer.current = setTimeout(dismiss, 7000);
    };
    const off = onRealtime('booking:new', showBanner);
    return () => { off(); if (hideTimer.current) clearTimeout(hideTimer.current); };
  }, []);

  // Checkout request from a finder -> show a persistent confirm banner.
  useEffect(() => {
    const onReq = (p: any) => {
      const slot = p?.slot_name ? String(p.slot_name).split('_').pop() : '';
      setCheckoutReq({ id: p?.id, title: p?.spot_title || 'your spot', slot: slot || '' });
      try { Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning); } catch {}
      setTimeout(() => { try { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy); } catch {} }, 220);
      Animated.spring(slide2, { toValue: 0, useNativeDriver: true, bounciness: 10, speed: 12 }).start();
    };
    const off = onRealtime('booking:checkout_requested', onReq);
    return () => off();
  }, []);

  // Also show checkouts that came in while the app was closed: look for any
  // booking waiting on this owner when the app opens or comes back to the
  // front. (The server confirms automatically after 15 minutes.)
  const loadPendingCheckout = async () => {
    try {
      const res = await apiClient.get('/bookings/spotter-bookings');
      const pending = (res.data?.data || []).find((b: any) => b.status === 'checkout_pending');
      if (!pending) return;
      const slot = pending.slot_name ? String(pending.slot_name).split('_').pop() : '';
      setCheckoutReq({ id: pending.id, title: pending.parking_spots?.title || 'your spot', slot: slot || '' });
      Animated.spring(slide2, { toValue: 0, useNativeDriver: true, bounciness: 10, speed: 12 }).start();
    } catch {}
  };

  useEffect(() => {
    if (checkingAuth) return;
    loadPendingCheckout();
    const sub = AppState.addEventListener('change', (st: string) => { if (st === 'active') loadPendingCheckout(); });
    return () => sub.remove();
  }, [checkingAuth]);

  const dismissCheckout = () => {
    Animated.timing(slide2, { toValue: -140, duration: 280, useNativeDriver: true }).start(() => setCheckoutReq(null));
  };

  // The owner's answer when the car is still sitting there.
  //
  // "Not yet" only hid this banner, and the server confirmed the checkout
  // anyway after fifteen minutes -- so a driver could end their session from
  // anywhere, wait out an owner who was asleep, and leave the car in the bay
  // with the meter stopped. This sends them back and restarts their time.
  const disputeCheckout = () => {
    if (!checkoutReq?.id) return;
    Alert.alert(
      'Car is still here?',
      'We will tell the driver to move their vehicle and end the session at your spot. Their parking time keeps running until they do.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Tell the driver',
          style: 'destructive',
          onPress: async () => {
            try {
              setConfirming(true);
              const res = await apiClient.post(`/bookings/${checkoutReq.id}/dispute-checkout`);
              try { Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success); } catch {}
              dismissCheckout();
              Alert.alert('Driver told', res?.data?.message || 'The driver has been asked to move their car.');
            } catch (e: any) {
              Alert.alert('Could not send', e?.response?.data?.message || 'Please try again.');
              if (e?.response?.status === 400) dismissCheckout();
            } finally {
              setConfirming(false);
            }
          },
        },
      ]
    );
  };

  const confirmCheckout = () => {
    if (!checkoutReq?.id) return;
    Alert.alert(
      'Confirm checkout',
      `Confirm the vehicle has left ${checkoutReq.title}${checkoutReq.slot ? ` (slot ${checkoutReq.slot})` : ''}? This lets the driver pay and frees your spot.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Car is still here', style: 'destructive', onPress: disputeCheckout },
        {
          text: 'Confirm',
          onPress: async () => {
            try {
              setConfirming(true);
              await apiClient.post(`/bookings/${checkoutReq.id}/confirm-checkout`);
              try { Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success); } catch {}
              dismissCheckout();
              // Another car may also be waiting.
              setTimeout(loadPendingCheckout, 600);
            } catch (e: any) {
              Alert.alert('Could not confirm', e?.response?.data?.message || 'Please try again.');
              // Already confirmed (for example by the 15-minute auto-confirm): clear it.
              if (e?.response?.status === 400) dismissCheckout();
            } finally {
              setConfirming(false);
            }
          },
        },
      ]
    );
  };

  const openVerify = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    dismiss();
    router.push('/spotter/verify');
  };

  if (checkingAuth) {
    return (
      <View style={{ flex: 1, backgroundColor: SC.bg, justifyContent: 'center', alignItems: 'center' }}>
        <ActivityIndicator color={SC.accent} size="large" />
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarStyle: {
            backgroundColor: SC.bgCard,
            borderTopWidth: 0,
            height: 72,
            paddingBottom: 14,
            paddingTop: 8,
            elevation: 0,
            shadowOpacity: 0,
          },
          tabBarActiveTintColor: SC.accent,
          tabBarInactiveTintColor: SC.textMuted,
          tabBarLabelStyle: {
            fontSize: 10,
            fontWeight: '700',
            letterSpacing: 0.3,
          },
        }}
      >
        <Tabs.Screen
          name="index"
          options={{
            title: 'Dashboard',
            tabBarIcon: ({ color, size }) => (
              <Ionicons name="grid" size={ICON.tile} color={color} />
            ),
          }}
        />
        <Tabs.Screen
          name="verify"
          options={{
            title: 'Verify',
            tabBarIcon: ({ focused, size }) => (
              <Ionicons name="shield-checkmark" size={ICON.tile} color={focused ? SC.warning : SC.textMuted} />
            ),
            tabBarActiveTintColor: SC.warning,
          }}
        />
        <Tabs.Screen
          name="spots"
          options={{
            title: 'Spots',
            tabBarIcon: ({ color, size }) => (
              <Ionicons name="location" size={ICON.tile} color={color} />
            ),
          }}
        />
        {/*
          Earnings had NO entry here, and Expo Router auto-creates a tab for
          every route file in this directory — so the tab existed anyway, with
          a placeholder glyph and the raw filename "earnings" as its label,
          sitting in production next to four properly titled tabs.

          MaterialCommunityIcons rather than Ionicons because Ionicons has no
          rupee glyph at all (checked: nothing matching rupee, inr or currency
          in its glyph map), and a rupee says "money" in one character where
          Ionicons' generic "cash" does not. Size is ICON.tile, the same as the
          other four.
        */}
        <Tabs.Screen
          name="earnings"
          options={{
            title: 'Earnings',
            tabBarIcon: ({ color }) => (
              <MaterialCommunityIcons name="currency-inr" size={ICON.tile} color={color} />
            ),
          }}
        />
        <Tabs.Screen
          name="support"
          options={{
            title: 'Support',
            tabBarIcon: ({ color, size }) => (
              <Ionicons name="chatbubble-ellipses" size={ICON.tile} color={color} />
            ),
          }}
        />
        <Tabs.Screen
          name="payout-setup"
          options={{
            title: 'Payout Setup',
            href: null,
          }}
        />
        <Tabs.Screen
          name="verification"
          options={{
            title: 'Verification',
            href: null,
            tabBarStyle: { display: 'none' },
          }}
        />
        {/*
          Per-SPOT verification. href: null because it is reached from the
          badge on a spot in the Spots tab, not from the tab bar — an owner
          with four driveways opens it once per driveway, so it is never a
          single destination.
        */}
        <Tabs.Screen
          name="spot-verification"
          options={{
            title: 'Verify spot',
            href: null,
            tabBarStyle: { display: 'none' },
          }}
        />
      </Tabs>

      {/* #2 Loud new-booking banner overlay */}
      {banner ? (
        <Animated.View
          pointerEvents="box-none"
          style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: [{ translateY: slide }], zIndex: 999, paddingTop: Platform.OS === 'ios' ? 54 : 34 }}
        >
          <TouchableOpacity
            activeOpacity={0.9}
            onPress={openVerify}
            style={{ marginHorizontal: 12, backgroundColor: SC.success, borderRadius: 16, paddingVertical: 14, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 10 }}
          >
            <Ionicons name="notifications" size={ICON.action} color="#fff" style={{ marginRight: 12 }} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#fff', fontWeight: '900', fontSize: 16 }}>{banner.title}</Text>
              <Text style={{ color: 'rgba(255,255,255,0.92)', fontSize: 12.5, marginTop: 1 }} numberOfLines={1}>{banner.sub}</Text>
            </View>
            <Ionicons name="chevron-forward" size={ICON.tile} color="#fff" />
          </TouchableOpacity>
        </Animated.View>
      ) : null}

      {/* Checkout-confirm gate banner (persistent until the owner acts) */}
      {checkoutReq ? (
        <Animated.View
          pointerEvents="box-none"
          style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: [{ translateY: slide2 }], zIndex: 1000, paddingTop: Platform.OS === 'ios' ? 54 : 34 }}
        >
          <TouchableOpacity
            activeOpacity={0.9}
            onPress={confirmCheckout}
            style={{ marginHorizontal: 12, backgroundColor: SC.warning, borderRadius: 16, paddingVertical: 14, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 10 }}
          >
            <Ionicons name="exit-outline" size={ICON.action} color="#fff" style={{ marginRight: 12 }} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#fff', fontWeight: '900', fontSize: 16 }}>Driver checking out</Text>
              <Text style={{ color: 'rgba(255,255,255,0.92)', fontSize: 12.5, marginTop: 1 }} numberOfLines={1}>
                {checkoutReq.title}{checkoutReq.slot ? ` · slot ${checkoutReq.slot}` : ''} · tap to confirm
              </Text>
            </View>
            {confirming ? <ActivityIndicator color="#fff" /> : <Ionicons name="checkmark-circle" size={ICON.tile} color="#fff" />}
          </TouchableOpacity>
        </Animated.View>
      ) : null}
    </View>
  );
}

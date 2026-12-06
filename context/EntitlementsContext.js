import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import {
    doc,
    getDoc,
    increment,
    onSnapshot,
    serverTimestamp,
    setDoc,
} from "firebase/firestore";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as StoreReview from "expo-store-review";
import { db } from "../utils/firebase";
import {
    INTRO_ELIGIBILITY_STATUS,
    Purchases,
    configurePurchases,
    isProInfo,
    purchasesAvailable,
} from "../utils/purchases";
import { report } from "../utils/report";
import { useAuth } from "./AuthContext";

// Free users get this many AI generations before the paywall.
export const FREE_AI_TRIES = 3;
// Free users can keep this many saved designs; saving another needs Pro.
// Designs already saved stay editable either way.
export const FREE_SAVED_DESIGNS = 1;

const EntitlementsContext = createContext(null);

export const EntitlementsProvider = ({ children }) => {
    const { user } = useAuth();
    // Pro comes from RevenueCat when configured; otherwise from the Firestore
    // stub flag. `aiTriesUsed` always lives in Firestore.
    const [firestorePro, setFirestorePro] = useState(false);
    const [rcPro, setRcPro] = useState(false);
    const [aiTriesUsed, setAiTriesUsed] = useState(0);
    const [loading, setLoading] = useState(true);
    const [packages, setPackages] = useState([]); // offering.availablePackages
    // productId -> may this customer actually use the product's intro offer?
    const [introEligible, setIntroEligible] = useState({});
    // Which user Firestore and RevenueCat last answered for. Keyed by uid (not
    // a boolean) so the first render after a sign-in can't reuse the previous
    // session's answer and show a subscriber the login paywall.
    const [fsLoadedUid, setFsLoadedUid] = useState(null);
    const [rcCheckedUid, setRcCheckedUid] = useState(null);
    // The login paywall shows at most once per app launch (per sign-in).
    const loginPaywallShownRef = useRef(false);

    const pro = purchasesAvailable ? rcPro : firestorePro;

    // --- Firestore: free-tries counter (+ stub pro when RevenueCat is off) ---
    useEffect(() => {
        if (!user) {
            setFirestorePro(false);
            setAiTriesUsed(0);
            setLoading(false);
            return undefined;
        }
        setLoading(true);
        const ref = doc(db, "users", user.uid);

        getDoc(ref)
            .then((snap) => {
                if (!snap.exists()) {
                    setDoc(ref, {
                        pro: false,
                        aiTriesUsed: 0,
                        createdAt: serverTimestamp(),
                    }).catch(() => {});
                }
            })
            .catch(() => {});

        const unsub = onSnapshot(
            ref,
            (snap) => {
                const d = snap.data() || {};
                setFirestorePro(!!d.pro);
                setAiTriesUsed(d.aiTriesUsed || 0);
                setLoading(false);
                setFsLoadedUid(user.uid);
            },
            () => {
                setLoading(false);
                setFsLoadedUid(user.uid);
            }
        );

        // Firestore can throw INTERNAL ASSERTION FAILED if the listener is torn
        // down in the same tick as a sign-out credential change. That throw is
        // synchronous inside React's effect cleanup, so unguarded it kills the app.
        return () => {
            try {
                unsub();
            } catch (e) {
                report(e, { feature: "firestore", op: "unsubscribe:entitlements" });
            }
        };
    }, [user]);

    // Fetch the current offering's packages. Exposed so the paywall can retry
    // when the first fetch failed and it has no plans to show.
    const refreshOfferings = useCallback(async () => {
        if (!purchasesAvailable) return [];
        try {
            const offerings = await Purchases.getOfferings();
            const pkgs = offerings.current?.availablePackages ?? [];
            console.log(
                "RevenueCat current offering:",
                offerings.current?.identifier,
                "packages:",
                pkgs.map(
                    (p) => `${p.packageType}/${p.identifier}/${p.product?.identifier}`
                ),
                "allOfferings:",
                Object.keys(offerings.all || {})
            );
            setPackages(pkgs);
            return pkgs;
        } catch (e) {
            report(e, { feature: "revenuecat", op: "getOfferings" });
            return [];
        }
    }, []);

    // --- RevenueCat: configure + listen for entitlement changes + offerings ---
    useEffect(() => {
        if (!purchasesAvailable) return undefined;
        configurePurchases();

        const listener = (info) => setRcPro(isProInfo(info));
        Purchases.addCustomerInfoUpdateListener(listener);

        Purchases.getCustomerInfo()
            .then((info) => setRcPro(isProInfo(info)))
            .catch((e) => report(e, { feature: "revenuecat", op: "getCustomerInfo" }));

        refreshOfferings();

        return () => Purchases.removeCustomerInfoUpdateListener(listener);
    }, [refreshOfferings]);

    // A product carries its introPrice whether or not this customer may use it
    // — Apple grants one intro offer per subscription group, per Apple ID — so
    // ask RevenueCat before the paywall promises anyone a free trial.
    const refreshIntroEligibility = useCallback(async (ids) => {
        if (!purchasesAvailable || !ids.length) return;
        // The eligibility API is iOS-only; on Android it always answers UNKNOWN.
        // Play Billing already returns only the offers a customer can use, so
        // there the product's introPrice is a reliable signal on its own.
        if (Platform.OS !== "ios") {
            setIntroEligible(Object.fromEntries(ids.map((id) => [id, true])));
            return;
        }
        try {
            const res = await Purchases.checkTrialOrIntroductoryPriceEligibility(ids);
            setIntroEligible(
                Object.fromEntries(
                    ids.map((id) => [
                        id,
                        res?.[id]?.status ===
                            INTRO_ELIGIBILITY_STATUS.INTRO_ELIGIBILITY_STATUS_ELIGIBLE,
                    ])
                )
            );
        } catch (e) {
            // Fail closed: show normal pricing rather than advertise a trial we
            // could not confirm the customer will be given.
            report(e, { feature: "revenuecat", op: "introEligibility" });
            setIntroEligible({});
        }
    }, []);

    // Re-check when the plans load and when the signed-in customer changes.
    useEffect(() => {
        const ids = packages.map((p) => p.product?.identifier).filter(Boolean);
        if (ids.length) refreshIntroEligibility(ids);
    }, [packages, user, refreshIntroEligibility]);

    // Tie the RevenueCat identity to the Firebase user so entitlements follow
    // the account across devices.
    useEffect(() => {
        if (!purchasesAvailable) return;
        if (user) {
            Purchases.logIn(user.uid)
                .then(({ customerInfo }) => setRcPro(isProInfo(customerInfo)))
                .catch((e) => report(e, { feature: "revenuecat", op: "logIn" }))
                .finally(() => setRcCheckedUid(user.uid));
        } else {
            loginPaywallShownRef.current = false;
            // Only log out a previously-identified user — RevenueCat errors if
            // logOut is called while already anonymous (e.g. on first launch).
            Purchases.isAnonymous()
                .then((anon) => (anon ? null : Purchases.logOut()))
                .catch(() => {});
            setRcPro(false);
        }
    }, [user]);

    const aiTriesLeft = pro ? Infinity : Math.max(0, FREE_AI_TRIES - aiTriesUsed);
    const canUseAi = pro || aiTriesLeft > 0;
    // Subscription status is settled (Firestore and RevenueCat both answered).
    const proKnown =
        !!user &&
        fsLoadedUid === user.uid &&
        (!purchasesAvailable || rcCheckedUid === user.uid);

    // Show the paywall once after login to anyone not subscribed. It can be
    // closed; returns true when the caller should navigate to it.
    // The "wow moment" paywall: once per user (per device), the first time
    // they save a design or look at their plan in 3D. Resolves true when the
    // caller should show it, and marks it shown in the same step.
    const takeWowPaywall = async () => {
        if (!user || !proKnown || pro) return false;
        const key = `wowPaywallShown:${user.uid}`;
        try {
            if (await AsyncStorage.getItem(key)) return false;
            await AsyncStorage.setItem(key, "1");
            return true;
        } catch {
            return false; // storage unavailable: skip rather than nag repeatedly
        }
    };

    const takeLoginPaywall = () => {
        if (!user || !proKnown || pro || loginPaywallShownRef.current) return false;
        loginPaywallShownRef.current = true;
        return true;
    };

    const recordAiUse = async () => {
        if (pro || !user) return;
        try {
            await setDoc(
                doc(db, "users", user.uid),
                { aiTriesUsed: increment(1) },
                { merge: true }
            );
        } catch {
            // best-effort
        }
    };

    const onAiSuccess = async () => {
        await recordAiUse();
        try {
            if (await StoreReview.hasAction()) {
                await StoreReview.requestReview();
            }
        } catch {
            // ignore — rating is best-effort
        }
    };

    // Purchase a RevenueCat package (weekly / monthly). Returns true if the user
    // is Pro afterward. Throws (with e.userCancelled) if the user backs out.
    const purchase = async (pkg) => {
        const { customerInfo } = await Purchases.purchasePackage(pkg);
        const active = isProInfo(customerInfo);
        setRcPro(active);
        return active;
    };

    const restore = async () => {
        const info = await Purchases.restorePurchases();
        const active = isProInfo(info);
        setRcPro(active);
        return active;
    };

    // Dev-only fallback used when RevenueCat isn't configured (no SDK key).
    const activatePro = async () => {
        if (!user) return;
        await setDoc(doc(db, "users", user.uid), { pro: true }, { merge: true });
    };

    return (
        <EntitlementsContext.Provider
            value={{
                pro,
                aiTriesUsed,
                aiTriesLeft,
                canUseAi,
                loading,
                packages,
                introEligible,
                purchasesAvailable,
                purchase,
                restore,
                recordAiUse,
                onAiSuccess,
                activatePro,
                refreshOfferings,
                proKnown,
                takeLoginPaywall,
                takeWowPaywall,
            }}
        >
            {children}
        </EntitlementsContext.Provider>
    );
};

export const useEntitlements = () => useContext(EntitlementsContext);

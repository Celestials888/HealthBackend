const { onObjectFinalized } = require("firebase-functions/v2/storage");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
const crypto = require("crypto");
const Razorpay = require("razorpay");
const { GoogleGenAI } = require("@google/genai");

admin.initializeApp();

const ai = new GoogleGenAI({
    vertexai: true,
    project: "healthwallet-8ad1e",
    location: "global"
});

const RAZORPAY_KEY_ID = defineSecret("RAZORPAY_KEY_ID");
const RAZORPAY_KEY_SECRET = defineSecret("RAZORPAY_KEY_SECRET");
const RAZORPAY_WEBHOOK_SECRET = defineSecret("RAZORPAY_WEBHOOK_SECRET");

const SUBSCRIPTION_QUOTAS = {
    FREE: 3,
    PLUS: 5,
    FAMILY: 10,
    SUPER_FAMILY: 30,
    FREE_ALL: 30
};

const PLAN_CONFIG = {
    PLUS: { quota: 5, monthlyInr: 99, yearlyInr: 799 },
    FAMILY: { quota: 10, monthlyInr: 199, yearlyInr: 1499 },
    SUPER_FAMILY: { quota: 30, monthlyInr: 299, yearlyInr: 2399 }
};

const PROMO_DISCOUNTS = {
    DISCOUNT_10: 10,
    DISCOUNT_20: 20
};

function defaultSubscription(nowMs = Date.now()) {
    return {
        plan: "FREE",
        cycle: "NONE",
        status: "ACTIVE",
        monthlyQuota: 0,
        monthlyUploadsUsed: 0,
        cycleStartMillis: 0,
        freeUploadsUsed: 0,
        promoCode: "",
        promoType: "",
        discountPercent: 0,
        updatedAt: nowMs
    };
}

function getMonthStartMillis(nowMs = Date.now()) {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0);
}

function computePlanPriceInr(plan, cycle, discountPercent = 0) {
    const cfg = PLAN_CONFIG[plan];
    if (!cfg) return null;
    const baseInr = cycle === "YEARLY" ? cfg.yearlyInr : cfg.monthlyInr;
    const pct = Number(discountPercent || 0);
    if (pct <= 0) return baseInr;
    return Math.max(1, Math.round((baseInr * (100 - pct)) / 100));
}

async function resolveDiscountForOrder(uid, rawPromoCode, nowMs = Date.now()) {
    const code = String(rawPromoCode || "").trim().toUpperCase();
    if (!code) {
        return { promoCode: "", promoType: "", discountPercent: 0 };
    }

    const db = admin.database();
    const snap = await db.ref(`promoCodes/${code}`).get();
    if (!snap.exists()) {
        throw new HttpsError("not-found", "Invalid promo code.");
    }

    const promo = snap.val() || {};
    const type = String(promo.type || "").toUpperCase();
    const expiresAt = Number(promo.validUntilMillis || 0);
    if (!promo.active || (expiresAt > 0 && nowMs > expiresAt)) {
        throw new HttpsError("failed-precondition", "Promo code is inactive or expired.");
    }

    if (type === "FREE_ALL") {
        throw new HttpsError("failed-precondition", "FREE_ALL promo does not require payment.");
    }

    const discountPercent = PROMO_DISCOUNTS[type];
    if (!discountPercent) {
        throw new HttpsError("failed-precondition", "Unsupported promo code type.");
    }

    const userPromoSnap = await db.ref(`users/${uid}/subscription/promoCode`).get();
    const appliedUserCode = String(userPromoSnap.val() || "").trim().toUpperCase();
    if (appliedUserCode && appliedUserCode !== code) {
        throw new HttpsError("failed-precondition", "Promo code mismatch with active account promo.");
    }

    return { promoCode: code, promoType: type, discountPercent };
}

async function resolveOrderUid(orderId, explicitUid = "") {
    if (explicitUid) return explicitUid;
    const db = admin.database();
    const indexSnap = await db.ref(`orderIndex/${orderId}`).get();
    if (indexSnap.exists() && indexSnap.val()) {
        return String(indexSnap.val());
    }
    return "";
}

async function activateSubscriptionFromOrder(orderId, paymentId, explicitUid = "", nowMs = Date.now()) {
    const db = admin.database();
    const uid = await resolveOrderUid(orderId, explicitUid);
    if (!uid) {
        throw new Error(`Uid for order ${orderId} not found`);
    }

    const orderRef = db.ref(`users/${uid}/paymentOrders/${orderId}`);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists()) {
        throw new Error(`Order ${orderId} not found under user ${uid}`);
    }

    const order = orderSnap.val();
    const plan = String(order.plan || "").toUpperCase();
    const cycle = String(order.cycle || "MONTHLY").toUpperCase();
    const cfg = PLAN_CONFIG[plan];
    if (!cfg) {
        throw new Error(`Invalid order payload for ${orderId}`);
    }

    const monthStart = getMonthStartMillis(nowMs);
    const subRef = db.ref(`users/${uid}/subscription`);

    let alreadyPaid = false;
    const txResult = await orderRef.transaction((current) => {
        if (!current) return current;
        if (current.status === "PAID") {
            alreadyPaid = true;
            return current;
        }
        return {
            ...current,
            status: "PAID",
            paymentId: paymentId || current.paymentId || "",
            paidAt: nowMs
        };
    });

    if (!txResult.committed || alreadyPaid) return;

    await subRef.update({
        plan,
        cycle,
        status: "ACTIVE",
        monthlyQuota: cfg.quota,
        monthlyUploadsUsed: 0,
        cycleStartMillis: monthStart,
        promoCode: order.promoCode || "",
        promoType: order.promoType || "",
        discountPercent: Number(order.discountPercent || 0),
        lastOrderId: orderId,
        lastPaymentId: paymentId || "",
        updatedAt: nowMs
    });
}

async function resolveSubscriptionQuota(uid, nowMs = Date.now()) {
    const db = admin.database();
    const subSnap = await db.ref(`users/${uid}/subscription`).get();
    const sub = subSnap.exists() ? subSnap.val() : defaultSubscription(nowMs);

    const promoType = String(sub.promoType || "").toUpperCase();
    const effectivePlan = promoType === "FREE_ALL"
        ? "FREE_ALL"
        : String(sub.plan || "FREE").toUpperCase();

    if (effectivePlan === "FREE") {
        const used = Number(sub.freeUploadsUsed || 0);
        const limit = SUBSCRIPTION_QUOTAS.FREE;
        return {
            allowed: used < limit,
            plan: "FREE",
            used,
            limit,
            isMonthly: false
        };
    }

    const limit = Number(sub.monthlyQuota || SUBSCRIPTION_QUOTAS[effectivePlan] || 5);
    const monthStart = getMonthStartMillis(nowMs);
    const cycleStart = Number(sub.cycleStartMillis || 0);
    const used = cycleStart < monthStart ? 0 : Number(sub.monthlyUploadsUsed || 0);

    return {
        allowed: used < limit,
        plan: effectivePlan,
        used,
        limit,
        isMonthly: true
    };
}

async function incrementSubscriptionUpload(uid, nowMs = Date.now()) {
    const db = admin.database();
    const subRef = db.ref(`users/${uid}/subscription`);

    await subRef.transaction((current) => {
        const sub = current && current.plan ? current : defaultSubscription(nowMs);
        const promoType = String(sub.promoType || "").toUpperCase();
        const effectivePlan = promoType === "FREE_ALL"
            ? "FREE_ALL"
            : String(sub.plan || "FREE").toUpperCase();

        if (effectivePlan === "FREE") {
            return {
                ...sub,
                plan: "FREE",
                freeUploadsUsed: Number(sub.freeUploadsUsed || 0) + 1,
                updatedAt: nowMs
            };
        }

        const monthStart = getMonthStartMillis(nowMs);
        const cycleStart = Number(sub.cycleStartMillis || 0);
        const prevUsed = cycleStart < monthStart ? 0 : Number(sub.monthlyUploadsUsed || 0);
        const quota = Number(sub.monthlyQuota || SUBSCRIPTION_QUOTAS[effectivePlan] || 5);

        return {
            ...sub,
            plan: effectivePlan,
            monthlyQuota: quota,
            cycleStartMillis: monthStart,
            monthlyUploadsUsed: prevUsed + 1,
            updatedAt: nowMs
        };
    });
}

exports.initializeUserAccount = functions.auth.user().onCreate(async (user) => {
    const uid = user.uid;
    const userRef = admin.database().ref(`users/${uid}`);
    const snap = await userRef.get();
    if (!snap.exists()) {
        await userRef.set({
            phoneNumber: user.phoneNumber || "",
            subscription: defaultSubscription(Date.now()),
            createdAt: admin.database.ServerValue.TIMESTAMP,
            profiles: {}
        });
    } else if (!snap.child("subscription").exists()) {
        await userRef.child("subscription").set(defaultSubscription(Date.now()));
    }
});

exports.createSubscriptionOrder = onCall(
    { secrets: [RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET] },
    async (request) => {
        const uid = request.auth?.uid;
        if (!uid) {
            throw new HttpsError("unauthenticated", "Sign in required.");
        }

        const plan = String(request.data?.plan || "").trim().toUpperCase();
        const cycle = String(request.data?.cycle || "YEARLY").trim().toUpperCase();
        const rawPromoCode = request.data?.promoCode || "";

        if (!PLAN_CONFIG[plan]) {
            throw new HttpsError("invalid-argument", "Invalid plan selected.");
        }
        if (cycle !== "MONTHLY" && cycle !== "YEARLY") {
            throw new HttpsError("invalid-argument", "Invalid billing cycle.");
        }

        const nowMs = Date.now();
        const promoInfo = await resolveDiscountForOrder(uid, rawPromoCode, nowMs);
        const amountInr = computePlanPriceInr(plan, cycle, promoInfo.discountPercent);
        const amountPaise = amountInr * 100;

        const keyId = RAZORPAY_KEY_ID.value().trim();
        const keySecret = RAZORPAY_KEY_SECRET.value().trim();
        const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });

        const receipt = `sub_${uid.slice(0, 8)}_${nowMs}`;
        const rpOrder = await razorpay.orders.create({
            amount: amountPaise,
            currency: "INR",
            receipt,
            notes: {
                uid,
                plan,
                cycle,
                promoCode: promoInfo.promoCode,
                promoType: promoInfo.promoType
            }
        });

        const db = admin.database();
        await db.ref(`users/${uid}/paymentOrders/${rpOrder.id}`).set({
            uid,
            plan,
            cycle,
            amountInr,
            amountPaise,
            currency: "INR",
            promoCode: promoInfo.promoCode,
            promoType: promoInfo.promoType,
            discountPercent: promoInfo.discountPercent,
            status: "CREATED",
            createdAt: nowMs
        });
        await db.ref(`orderIndex/${rpOrder.id}`).set(uid);

        return {
            keyId,
            orderId: rpOrder.id,
            amountPaise,
            amountInr,
            currency: "INR",
            plan,
            cycle
        };
    }
);

exports.verifySubscriptionPayment = onCall(
    { secrets: [RAZORPAY_KEY_SECRET] },
    async (request) => {
        const uid = request.auth?.uid;
        if (!uid) {
            throw new HttpsError("unauthenticated", "Sign in required.");
        }

        const orderId = String(request.data?.orderId || "").trim();
        const paymentId = String(request.data?.razorpayPaymentId || "").trim();
        const signature = String(request.data?.razorpaySignature || "").trim();

        if (!orderId || !paymentId || !signature) {
            throw new HttpsError("invalid-argument", "Missing payment verification fields.");
        }

        const orderSnap = await admin.database().ref(`users/${uid}/paymentOrders/${orderId}`).get();
        if (!orderSnap.exists() || orderSnap.val().uid !== uid) {
            throw new HttpsError("permission-denied", "Order does not belong to this user.");
        }

        const expectedSig = crypto
            .createHmac("sha256", RAZORPAY_KEY_SECRET.value().trim())
            .update(`${orderId}|${paymentId}`)
            .digest("hex");

        const sigBuf = Buffer.from(signature, "utf8");
        const expBuf = Buffer.from(expectedSig, "utf8");
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
            throw new HttpsError("invalid-argument", "Invalid payment signature.");
        }

        await activateSubscriptionFromOrder(orderId, paymentId, uid);
        return { verified: true, orderId, paymentId };
    }
);

exports.razorpayWebhook = onRequest(
    { secrets: [RAZORPAY_WEBHOOK_SECRET] },
    async (req, res) => {
        if (req.method !== "POST") {
            res.status(405).send("Method Not Allowed");
            return;
        }

        const receivedSig = String(req.get("X-Razorpay-Signature") || "").trim();
        const rawBody = req.rawBody;
        if (!receivedSig || !rawBody) {
            res.status(400).send("Missing signature or raw body");
            return;
        }

        const expectedSig = crypto
            .createHmac("sha256", RAZORPAY_WEBHOOK_SECRET.value().trim())
            .update(rawBody)
            .digest("hex");

        const recBuf = Buffer.from(receivedSig, "utf8");
        const expBuf = Buffer.from(expectedSig, "utf8");
        if (recBuf.length !== expBuf.length || !crypto.timingSafeEqual(recBuf, expBuf)) {
            res.status(401).send("Invalid webhook signature");
            return;
        }

        const payload = req.body || {};
        const eventName = payload.event;
        if (eventName === "payment.captured" || eventName === "order.paid") {
            const paymentEntity = payload.payload?.payment?.entity || {};
            const orderEntity = payload.payload?.order?.entity || {};
            const orderId = paymentEntity.order_id || orderEntity.id;
            const paymentId = paymentEntity.id || "";
            const notesUid = paymentEntity.notes?.uid || orderEntity.notes?.uid || "";

            if (orderId) {
                try {
                    await activateSubscriptionFromOrder(orderId, paymentId, notesUid);
                } catch (err) {
                    console.error("Webhook order activation failed:", err);
                    res.status(500).send("Activation error");
                    return;
                }
            }
        }

        res.status(200).json({ ok: true });
    }
);

function resolveMimeType(filePath, contentType) {
    if (contentType && (contentType === "application/pdf" || contentType.startsWith("image/"))) {
        return contentType;
    }
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".pdf")) return "application/pdf";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".webp")) return "image/webp";
    return null;
}

exports.handleHealthStorageTrigger = onObjectFinalized({
    cpu: 1,
    memory: "2GiB",
    timeoutSeconds: 300
}, async (event) => {
    const fileBucket = event.data.bucket;
    const filePath = event.data.name;
    const contentType = event.data.contentType || "";

    if (!filePath) return null;

    const mimeType = resolveMimeType(filePath, contentType);
    if (!mimeType) {
        console.log("Skipping unsupported file type:", filePath, contentType);
        return null;
    }

    // EXTRACT PATH: users/{uid}/{profileId}/{filename}
    const pathSegments = filePath.split("/");
    if (pathSegments.length < 4 || pathSegments[0] !== "users") {
        console.error("Invalid path structure or not a user upload:", filePath);
        return null;
    }

    const uid = pathSegments[1];
    const profileId = pathSegments[2];
    const fileName = pathSegments[pathSegments.length - 1];

    // Prefer hash embedded in filename (report_<hash>.<ext>), fallback to sanitized md5Hash
    const baseName = fileName.replace(/\.[^/.]+$/, "");
    const rawHash = baseName.startsWith("report_")
        ? baseName.slice("report_".length)
        : (event.data.md5Hash || baseName);
    const safeHashKey = rawHash.replace(/[.#$/[\]]/g, "_");

    const db = admin.database();
    const hashRef = db.ref(`users/${uid}/uploadedHashes/${profileId}/${safeHashKey}`);

    // If Android already marked this hash as processed/uploaded, skip duplicate extraction
    const existingHashSnap = await hashRef.get();
    if (existingHashSnap.exists() && existingHashSnap.val() === "PROCESSED") {
        console.log("Duplicate file already processed. Removing extra storage object:", filePath);
        await admin.storage().bucket(fileBucket).file(filePath).delete().catch(() => {});
        return null;
    }

    // Enforce upload quota before calling Gemini Flash so over-quota files never incur AI costs
    const quotaCheck = await resolveSubscriptionQuota(uid);
    if (!quotaCheck.allowed) {
        console.warn(`Upload quota exceeded for uid=${uid}, plan=${quotaCheck.plan} (${quotaCheck.used}/${quotaCheck.limit}). Removing file: ${filePath}`);
        await admin.storage().bucket(fileBucket).file(filePath).delete().catch(() => {});
        await db.ref(`users/${uid}/subscription/lastBlockedAt`).set(admin.database.ServerValue.TIMESTAMP).catch(() => {});
        return null;
    }

    try {
        const response = await ai.models.generateContent({
            model: "gemini-3.8-flash",
            contents: [{
                role: "user",
                parts: [
                    {
                        text: `
                        Act as a professional medical record digitizer.
                        Scan the provided laboratory report and extract the following into a structured JSON format:

                        JSON Structure:
                        {
                          "patientName": "Name",
                          "lab": "Laboratory Name",
                          "testDate": "DD/MM/YYYY",
                          "doctor": "Doctor Name",
                          "testAsked": "Names of requested tests",
                          "tests": [
                            {
                              "testname": "Name of the test",
                              "currentValue": "Value",
                              "unit": "Unit of measurement",
                              "referenceRange": "Normal range",
                          "status": "Normal, High, or Low"
                            }
                          ]
                        }

                        Rules:
                        - Use "N/A" for any missing fields.
                        - Ensure "referenceRange" is a single string (e.g., "70-100").
                        - Output ONLY raw JSON. No markdown.
                        `
                    },
                    {
                        fileData: {
                            fileUri: `gs://${fileBucket}/${filePath}`,
                            mimeType
                        }
                    }
                ]
            }]
        });

        const rawText = (response.text || "").replace(/```json|```/g, "").trim();
        const healthData = JSON.parse(rawText);

        await db.ref(`users/${uid}/profiles/${profileId}/testReports`).push({
            ...healthData,
            sourceFile: filePath,
            processedAt: admin.database.ServerValue.TIMESTAMP
        });

        await hashRef.set("PROCESSED");
        await incrementSubscriptionUpload(uid);
        console.log(`Success: Data extracted and saved for Profile: ${profileId}`);
    } catch (error) {
        console.error("Gemini Extraction Error:", error);
        await hashRef.remove().catch(() => {});
    }
});

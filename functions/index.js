const { onObjectFinalized } = require("firebase-functions/v2/storage");
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
const { GoogleGenAI } = require("@google/genai");

admin.initializeApp();

const ai = new GoogleGenAI({
    vertexai: true,
    project: "healthwallet-8ad1e",
    location: "global"
});

exports.initializeUserAccount = functions.auth.user().onCreate(async (user) => {
    const uid = user.uid;
    const userRef = admin.database().ref(`users/${uid}`);
    const snap = await userRef.get();
    if (!snap.exists()) {
        await userRef.set({
            phoneNumber: user.phoneNumber || "",
            createdAt: admin.database.ServerValue.TIMESTAMP,
            profiles: {}
        });
    }
});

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
        console.log(`Success: Data extracted and saved for Profile: ${profileId}`);
    } catch (error) {
        console.error("Gemini Extraction Error:", error);
        await hashRef.remove().catch(() => {});
    }
});
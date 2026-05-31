const { onObjectFinalized } = require("firebase-functions/v2/storage");
const functions = require("firebase-functions/v1"); // Use v1 for Auth
const admin = require("firebase-admin");
const { GoogleGenAI } = require("@google/genai"); 
const { logger } = require("firebase-functions");

admin.initializeApp();

//// 1. Initialize with vertexai: true for Google Cloud environment
const ai = new GoogleGenAI({ 
    vertexai: true, 
    project: 'healthwallet-8ad1e', 
    location: 'us-central1' 
});

/**
 * 1. TRIGGER: On New User Registration
 * Automatically creates a user profile in the Realtime Database.
 */
// Use the classic v1 syntax for the user trigger
exports.initializeUserAccount = functions.auth.user().onCreate(async (user) => {
    const uid = user.uid;
    return admin.database().ref(`users/${uid}`).set({
        profile: { email: user.email, createdAt: admin.database.ServerValue.TIMESTAMP }
    });
});

exports.handleHealthStorageTrigger = onObjectFinalized({ 
    cpu: 1, 
    memory: "2GiB", 
    timeoutSeconds: 300 
}, async (event) => {
    const fileBucket = event.data.bucket;
    const filePath = event.data.name;

    if (!filePath.endsWith(".pdf")) return null;
	
	const fileHash = event.data.md5Hash;
	
	// 1. Extract the UID from the path
    const pathSegments = filePath.split('/');
	// Safety check: ensure path is users/UID/filename
    if (pathSegments.length < 3 || pathSegments[0] !== 'users') {
        console.error("Invalid path structure:", filePath);
        return null;
    }
    if (pathSegments[0] !== 'users' || pathSegments.length < 3) {
        console.log("Not a user upload, skipping.");
        return;
    }
    const uid = pathSegments[1];


	const existingHashes = await admin.database().ref(`users/${uid}/uploadedHashes/${fileHash}`).get();
	if (existingHashes.exists()) {
        console.log("Duplicate file detected by backend. Deleting...");
        await admin.storage().bucket(event.data.bucket).file(event.data.name).delete();
        return null;
    }

    try {
        const response = await ai.models.generateContent({
            model: 'gemini-2.5-flash', 
            contents: [{
                role: "user",
                parts: [
                    { text: `
                        Act as a professional medical record digitizer. 
                        Scan the provided laboratory report and extract the following into a structured JSON format:

                        1. Header Info: Patient Name, Age, Gender, Doctor's Name, Test Asked ,Test Date and Laboratory Name.
                        2. Test Results: For every test, extract:
                           - "testName": full name of the test.
                           - "currentValue": the actual result number or text.
                           - "unit": the unit (e.g., mg/dL).
                           - "referenceRange": the normal range listed.
                           - "status": (Normal, High, or Low).
                        3. Patient Advice: Any clinical notes, suggestions, or "Advice to Patient" sections found at the bottom.

                        JSON Structure:
                        {
                          "metadata": { "patientName": "", "age": "", "doctor": "", "lab": "" , "testAsked" : "" , "testDate" : ""},
                          "results": [ { "testName": "", "currentValue": "", "unit": "", "referenceRange": "", "status": "" } ],
                          "clinicalNotes": ""
                        }

                        Rules: 
                        - Use "N/A" for any missing fields.
                        - Ensure "referenceRange" is a single string (e.g., "70-100").
                        - Output ONLY raw JSON. No markdown.
                    `},
                    {
                        fileData: {
                            fileUri: `gs://${fileBucket}/${filePath}`,
                            mimeType: "application/pdf"
                        }
                    }
                ]
            }]
        });

        const healthData = JSON.parse(response.text.replace(/```json|```/g, "").trim());

        // Update: Saving to a structured path in Firebase
        const db = admin.database();
        await db.ref(`users/${uid}/healthReports`).push({
            ...healthData,
            sourceFile: filePath,
            processedAt: admin.database.ServerValue.TIMESTAMP
        });

        console.log("Success: Comprehensive medical data extracted.");

    } catch (error) {
        console.error("Gemini Extraction Error:", error);
    }
});
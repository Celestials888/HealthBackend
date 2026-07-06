const { onObjectFinalized } = require("firebase-functions/v2/storage");
const functions = require("firebase-functions/v1"); 
const admin = require("firebase-admin");
const { GoogleGenAI } = require("@google/genai"); 
const { logger } = require("firebase-functions");

admin.initializeApp();

const ai = new GoogleGenAI({ 
    vertexai: true, 
    project: 'healthwallet-8ad1e', 
    location: 'us-central1' 
});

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
	
    // EXTRACT PATH: users/{uid}/{profileId}/{filename}
    const pathSegments = filePath.split('/');
    if (pathSegments.length < 4 || pathSegments[0] !== 'users') {
        console.error("Invalid path structure or not a user upload:", filePath);
        return null;
    }
    
    const uid = pathSegments[1];
    const profileId = pathSegments[2]; // Captured from Android upload path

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

                        JSON Structure:
                        {
			  "patientName" : "Name",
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
        const db = admin.database();

        // WRITE TO THE CORRECT PROFILE'S VAULT
        await db.ref(`users/${uid}/profiles/${profileId}/testReports`).push({
            ...healthData,
            sourceFile: filePath,
            processedAt: admin.database.ServerValue.TIMESTAMP
        });

        console.log(`Success: Data extracted and saved for Profile: ${profileId}`);

    } catch (error) {
        console.error("Gemini Extraction Error:", error);
    }
});
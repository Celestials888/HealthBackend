const { onObjectFinalized } = require("firebase-functions/v2/storage");
const admin = require("firebase-admin");
const { GoogleGenAI } = require("@google/genai"); 

admin.initializeApp();

// 1. Initialize with vertexai: true for Google Cloud environment
const ai = new GoogleGenAI({ 
    vertexai: true, 
    project: 'healthwallet-8ad1e', 
    location: 'us-central1' 
});

exports.handleHealthStorageTrigger = onObjectFinalized({ 
    cpu: 1, 
    memory: "2GiB", 
    timeoutSeconds: 300 
}, async (event) => {
    const fileBucket = event.data.bucket;
    const filePath = event.data.name;

    if (!filePath.endsWith(".pdf")) return null;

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
        await db.ref("healthReports").push({
            ...healthData,
            sourceFile: filePath,
            processedAt: admin.database.ServerValue.TIMESTAMP
        });

        console.log("Success: Comprehensive medical data extracted.");

    } catch (error) {
        console.error("Gemini Extraction Error:", error);
    }
});
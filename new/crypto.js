// A robust E2EE module using native browser WebCrypto API

export const CryptoService = {
    // 1. Generate an ECDH Key Pair for the user when they first log in
    async generateKeyPair() {
      return await window.crypto.subtle.generateKey(
        { name: "ECDH", namedCurve: "P-256" },
        true, // extractable
        ["deriveKey", "deriveBits"]
      );
    },
  
    // 2. Export the Public Key to store in PostgreSQL (so others can find it)
    async exportPublicKey(keyPair) {
      const exported = await window.crypto.subtle.exportKey("jwk", keyPair.publicKey);
      return JSON.stringify(exported);
    },
  
    // 3. Derive a shared AES-GCM secret using My Private Key + Their Public Key
    async deriveSharedSecret(myPrivateKey, theirPublicKeyJwkStr) {
      const theirPublicKeyJwk = JSON.parse(theirPublicKeyJwkStr);
      const theirPublicKey = await window.crypto.subtle.importKey(
        "jwk",
        theirPublicKeyJwk,
        { name: "ECDH", namedCurve: "P-256" },
        true,
        []
      );
  
      return await window.crypto.subtle.deriveKey(
        { name: "ECDH", public: theirPublicKey },
        myPrivateKey,
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"]
      );
    },
  
    // 4. Encrypt the message (including the code snippets) BEFORE sending to Socket.IO
    async encryptMessage(sharedSecret, plainText) {
      const encoder = new TextEncoder();
      const data = encoder.encode(plainText);
      
      // The Initialization Vector (IV) must be unique per message
      const iv = window.crypto.getRandomValues(new Uint8Array(12));
      
      const cipherTextBuffer = await window.crypto.subtle.encrypt(
        { name: "AES-GCM", iv: iv },
        sharedSecret,
        data
      );
  
      // Combine IV and Ciphertext and convert to Base64 to send over WebSocket
      const combined = new Uint8Array(iv.length + cipherTextBuffer.byteLength);
      combined.set(iv);
      combined.set(new Uint8Array(cipherTextBuffer), iv.length);
      
      return btoa(String.fromCharCode(...combined));
    },
  
    // 5. Decrypt the message AFTER receiving from Socket.IO
    async decryptMessage(sharedSecret, base64Payload) {
      const combined = new Uint8Array(
        atob(base64Payload).split('').map(char => char.charCodeAt(0))
      );
      
      const iv = combined.slice(0, 12);
      const cipherText = combined.slice(12);
  
      const decryptedBuffer = await window.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: iv },
        sharedSecret,
        cipherText
      );
  
      const decoder = new TextDecoder();
      return decoder.decode(decryptedBuffer);
    }
  };
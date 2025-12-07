# FixMyIndia – Civic Issue Reporting Platform  
**Production REST API Documentation**  
Version 2.1.0 | Last Updated: 2025-12-08  

---

## 1. Project Overview  
FixMyIndia is a civic-issue reporting and governance platform that enables citizens to report, track, and escalate infrastructure and public-service issues. The platform supports multi-role access (Citizen, Moderator, Government, Support, Admin), geo-tagged issue reporting, end-to-end encrypted messaging, KYC verification, and a full moderation and escalation workflow.  

This document describes the complete REST API specification for the FixMyIndia backend service.

---

## 2. Base URL & Environment Setup  

| Environment | Base URL                          |
|-------------|-----------------------------------|
| Local       | `http://localhost:4000`           |
| Staging     | `https://api.staging.fixmyindia.in` |
| Production  | `https://api.fixmyindia.in`       |

All API endpoints are relative to the base URL.

---

## 3. Authentication & Authorization  

### 3.1 Authentication Flow  
- Phone-based OTP authentication is used for user registration and login.  
- After OTP verification, a **JWT bearer token** is issued.  
- This token must be included in the `Authorization` header for all protected endpoints.

### 3.2 Token Format  
```
Authorization: Bearer <JWT_TOKEN>
```

### 3.3 User Roles  
The platform supports the following roles, which define access permissions:  

| Role        | Description                                                                 |
|-------------|-----------------------------------------------------------------------------|
| `USER`      | Standard citizen user. Can report issues, vote, comment, follow, chat.      |
| `MODERATOR` | Can review reported content and moderate posts/comments.                    |
| `SUPPORT`   | Handles user support tickets and platform assistance.                       |
| `GOVT`      | Government officials who can update issue status and add official notes.    |
| `ADMIN`     | Full system access, including user role management and platform oversight.  |

A user may have multiple roles.

---

## 4. API Naming Conventions  
- Resource names are plural (e.g., `/posts`, `/users`).  
- Actions are expressed as suffixes (e.g., `/request-otp`, `/mark-read`).  
- Path parameters use kebab-case (e.g., `post-id`).  
- Query parameters use snake_case (e.g., `username`).  

---

## 5. Error Handling Standards  

### 5.1 HTTP Status Codes  

| Code | Meaning                              |
|------|--------------------------------------|
| 200  | Success                              |
| 201  | Created                              |
| 400  | Bad Request (validation error)       |
| 401  | Unauthorized (missing/invalid token) |
| 403  | Forbidden (insufficient permissions) |
| 404  | Resource Not Found                   |
| 409  | Conflict (e.g., duplicate username)  |
| 429  | Too Many Requests                    |
| 500  | Internal Server Error                |

### 5.2 Error Response Format  
```json
{
  "error": "ERROR_CODE",
  "message": "Human-readable error description.",
  "details": { }
}
```

---

## 6. Rate Limiting & Security Notes  
- Authentication endpoints are rate-limited per IP (5 requests per minute).  
- All authenticated endpoints require a valid JWT.  
- Sensitive endpoints (KYC, admin actions) have stricter rate limits.  
- File uploads are restricted to 10 MB per file.  
- Use HTTPS in production; local development uses HTTP.  

---

## 7. Detailed API Reference  

### 7.1 Health & System  

#### 7.1.1 Server Status  
**Endpoint:** `/`  
**Method:** `GET`  
**Description:** Check if the API server is running.  
**Headers:** None  
**Sample Request:**  
```http
GET http://localhost:4000/
```
**Sample Success Response:**  
```json
{
  "status": "ok",
  "timestamp": "2025-12-08T10:00:00Z",
  "version": "2.1.0"
}
```
**Authorization:** None  

---

### 7.2 Authentication  

#### 7.2.1 Request OTP  
**Endpoint:** `/auth/request-otp`  
**Method:** `POST`  
**Description:** Send an OTP to the provided phone number.  
**Headers:** `Content-Type: application/json`  
**Request Body:**  
```json
{
  "phone": "8888888888"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "message": "OTP sent successfully."
}
```
**Authorization:** None  

#### 7.2.2 Verify OTP  
**Endpoint:** `/auth/verify-otp`  
**Method:** `POST`  
**Description:** Verify OTP and receive JWT token.  
**Headers:** `Content-Type: application/json`  
**Request Body:**  
```json
{
  "phone": "8888888888",
  "otp": "421166"
}
```
**Sample Success Response:**  
```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "roles": ["USER"]
}
```
**Authorization:** None  

#### 7.2.3 Request Enable Account OTP  
**Endpoint:** `/auth/enable-request-otp`  
**Method:** `POST`  
**Description:** Send OTP to re-enable a disabled account.  
**Headers:** `Content-Type: application/json`  
**Request Body:**  
```json
{
  "phone": "9999999999"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "message": "OTP sent for account re-enable."
}
```
**Authorization:** None  

#### 7.2.4 Verify Enable Account OTP  
**Endpoint:** `/auth/enable-verify`  
**Method:** `POST`  
**Description:** Verify OTP and re-enable the account.  
**Headers:** `Content-Type: application/json`  
**Request Body:**  
```json
{
  "phone": "9999999999",
  "otp": "585756"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "message": "Account enabled successfully."
}
```
**Authorization:** None  

---

### 7.3 User & Profile Management  

#### 7.3.1 Get Current User  
**Endpoint:** `/users/me`  
**Method:** `GET`  
**Description:** Retrieve authenticated user's profile.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "phone": "9999999999",
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/avatar123.png",
  "roles": ["USER", "MODERATOR"],
  "profileVisibility": "public",
  "defaultAnonymous": true,
  "createdAt": "2025-12-01T12:00:00Z"
}
```
**Authorization:** User  

#### 7.3.2 Update Profile  
**Endpoint:** `/users/me`  
**Method:** `PATCH`  
**Description:** Update authenticated user's profile.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/avatar123.png",
  "profileVisibility": "public",
  "defaultAnonymous": true
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "updated": {
    "displayName": "Shakti",
    "username": "shakti_01"
  }
}
```
**Authorization:** User  

#### 7.3.3 Check Username Availability  
**Endpoint:** `/users/check-username`  
**Method:** `GET`  
**Description:** Check if a username is available.  
**Query Parameters:** `username` (required)  
**Sample Request:**  
```http
GET /users/check-username?username=shakti_01
```
**Sample Success Response:**  
```json
{
  "available": true
}
```
**Authorization:** None  

#### 7.3.4 Get User Profile by ID  
**Endpoint:** `/users/{userId}`  
**Method:** `GET`  
**Description:** Retrieve public profile of another user.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:**  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/avatar123.png",
  "profileVisibility": "public"
}
```
**Authorization:** User  

#### 7.3.5 Disable My Account  
**Endpoint:** `/users/me/disable`  
**Method:** `POST`  
**Description:** Disable the authenticated user's account.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "success": true,
  "message": "Account disabled. Use enable flow to reactivate."
}
```
**Authorization:** User  

#### 7.3.6 Delete Account Request  
**Endpoint:** `/users/me/delete-request`  
**Method:** `POST`  
**Description:** Initiate account deletion (30-day grace period).  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "success": true,
  "message": "Deletion requested. Account will be removed after 30 days."
}
```
**Authorization:** User  

---

### 7.4 KYC (Know Your Customer)  

#### 7.4.1 Submit KYC Request  
**Endpoint:** `/users/kyc`  
**Method:** `POST`  
**Description:** Submit KYC document for verification.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "docType": "aadhaar",
  "docNumber": "123412341234",
  "fullName": "Shakti Biplab"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "kycId": "kyc_abc123",
  "status": "pending"
}
```
**Authorization:** User  

#### 7.4.2 Get KYC Status  
**Endpoint:** `/users/kyc`  
**Method:** `GET`  
**Description:** Retrieve current KYC verification status.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "status": "verified",
  "docType": "aadhaar",
  "verifiedAt": "2025-12-05T14:30:00Z"
}
```
**Authorization:** User  

---

### 7.5 Consent Management  

#### 7.5.1 Submit Consent  
**Endpoint:** `/users/consent`  
**Method:** `POST`  
**Description:** Record user consent for terms, privacy, or marketing.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "type": "terms",
  "version": "1.0",
  "accepted": true
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "recorded": true
}
```
**Authorization:** User  

#### 7.5.2 List Consents  
**Endpoint:** `/users/consent`  
**Method:** `GET`  
**Description:** Retrieve all consent records for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "consents": [
    {
      "type": "terms",
      "version": "1.0",
      "accepted": true,
      "acceptedAt": "2025-12-01T10:00:00Z"
    },
    {
      "type": "privacy",
      "version": "1.2",
      "accepted": true,
      "acceptedAt": "2025-12-01T10:00:00Z"
    }
  ]
}
```
**Authorization:** User  

---

### 7.6 Posts & Feeds  

#### 7.6.1 Create Post  
**Endpoint:** `/posts`  
**Method:** `POST`  
**Description:** Report a civic issue with geo-tag and optional anonymity.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "imageUrl": "https://example.com/test_road.jpg",
  "description": "Massive pothole near main market, water filled and dangerous.",
  "category": "road",
  "lat": 20.2961,
  "lng": 85.8245,
  "state": "Odisha",
  "district": "Bhubaneswar",
  "pincode": "751001",
  "anonymous": false
}
```
**Sample Success Response:**  
```json
{
  "id": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "createdAt": "2025-12-08T10:15:00Z",
  "status": "pending",
  "votes": 0,
  "comments": 0
}
```
**Authorization:** User  

#### 7.6.2 List Posts  
**Endpoint:** `/posts`  
**Method:** `GET`  
**Description:** Retrieve paginated list of posts (public feed).  
**Query Parameters:**  
- `page` (default: 1)  
- `limit` (default: 20)  
- `category` (optional)  
- `state` (optional)  
- `district` (optional)  

**Sample Request:**  
```http
GET /posts?page=1&limit=20&category=road
```
**Sample Success Response:**  
```json
{
  "posts": [
    {
      "id": "d5e9f121-773d-40b9-8c70-5fef533d608d",
      "description": "Massive pothole...",
      "category": "road",
      "lat": 20.2961,
      "lng": 85.8245,
      "state": "Odisha",
      "district": "Bhubaneswar",
      "votes": 15,
      "comments": 3,
      "createdAt": "2025-12-08T10:15:00Z",
      "user": {
        "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
        "displayName": "Shakti",
        "avatarPath": "/files/avatar123.png"
      }
    }
  ],
  "total": 150,
  "page": 1,
  "limit": 20
}
```
**Authorization:** None (public)  

#### 7.6.3 Get Specific Post  
**Endpoint:** `/posts/{postId}`  
**Method:** `GET`  
**Description:** Retrieve a single post by ID.  
**Path Parameters:** `postId` (UUID)  
**Sample Success Response:**  
```json
{
  "id": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "description": "Massive pothole...",
  "category": "road",
  "lat": 20.2961,
  "lng": 85.8245,
  "state": "Odisha",
  "district": "Bhubaneswar",
  "votes": 15,
  "comments": 3,
  "createdAt": "2025-12-08T10:15:00Z",
  "user": {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "displayName": "Shakti",
    "avatarPath": "/files/avatar123.png"
  },
  "govtStatus": null,
  "govtNote": null
}
```
**Authorization:** None (public)  

---

### 7.7 Voting  

#### 7.7.1 Vote on Post  
**Endpoint:** `/votes/{postId}`  
**Method:** `POST`  
**Description:** Upvote (+1) or downvote (-1) a post.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `postId` (UUID)  
**Request Body:**  
```json
{
  "vote": 1
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "newTotal": 16
}
```
**Authorization:** User  

---

### 7.8 Comments  

#### 7.8.1 Add Comment  
**Endpoint:** `/comments/{postId}`  
**Method:** `POST`  
**Description:** Add a comment to a post.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `postId` (UUID)  
**Request Body:**  
```json
{
  "text": "I pass this road daily, super risky!"
}
```
**Sample Success Response:**  
```json
{
  "id": "comment_123",
  "text": "I pass this road daily, super risky!",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "createdAt": "2025-12-08T10:20:00Z"
}
```
**Authorization:** User  

#### 7.8.2 View Comments for Post  
**Endpoint:** `/comments/post/{postId}`  
**Method:** `GET`  
**Description:** Retrieve all comments for a specific post.  
**Path Parameters:** `postId` (UUID)  
**Sample Success Response:**  
```json
{
  "comments": [
    {
      "id": "comment_123",
      "text": "I pass this road daily, super risky!",
      "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "userDisplayName": "Shakti",
      "createdAt": "2025-12-08T10:20:00Z"
    }
  ],
  "total": 1
}
```
**Authorization:** None (public)  

---

### 7.9 Follow System  

#### 7.9.1 Follow a User  
**Endpoint:** `/follow/{userId}`  
**Method:** `POST`  
**Description:** Follow another user.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:**  
```json
{
  "success": true,
  "followed": true
}
```
**Authorization:** User  

#### 7.9.2 Unfollow a User  
**Endpoint:** `/follow/{userId}`  
**Method:** `DELETE`  
**Description:** Unfollow a previously followed user.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:**  
```json
{
  "success": true,
  "unfollowed": true
}
```
**Authorization:** User  

#### 7.9.3 List My Followers  
**Endpoint:** `/follow/followers/me`  
**Method:** `GET`  
**Description:** Retrieve list of users who follow the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "followers": [
    {
      "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
      "displayName": "Another User",
      "username": "user2",
      "avatarPath": "/files/avatar456.png",
      "followedAt": "2025-12-07T09:00:00Z"
    }
  ],
  "total": 1
}
```
**Authorization:** User  

#### 7.9.4 List Users I Follow  
**Endpoint:** `/follow/following/me`  
**Method:** `GET`  
**Description:** Retrieve list of users the authenticated user follows.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "following": [
    {
      "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "displayName": "Shakti",
      "username": "shakti_01",
      "avatarPath": "/files/avatar123.png",
      "followedAt": "2025-12-07T10:00:00Z"
    }
  ],
  "total": 1
}
```
**Authorization:** User  

---

### 7.10 Blocking  

#### 7.10.1 Block User  
**Endpoint:** `/users/block/{userId}`  
**Method:** `POST`  
**Description:** Block another user.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:**  
```json
{
  "success": true,
  "blocked": true
}
```
**Authorization:** User  

#### 7.10.2 Unblock User  
**Endpoint:** `/users/block/{userId}`  
**Method:** `DELETE`  
**Description:** Unblock a previously blocked user.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:**  
```json
{
  "success": true,
  "unblocked": true
}
```
**Authorization:** User  

#### 7.10.3 List Blocked Users  
**Endpoint:** `/users/blocked`  
**Method:** `GET`  
**Description:** Retrieve list of users blocked by the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "blocked": [
    {
      "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "displayName": "Shakti",
      "username": "shakti_01",
      "blockedAt": "2025-12-07T11:00:00Z"
    }
  ],
  "total": 1
}
```
**Authorization:** User  

---

### 7.11 Notifications  

#### 7.11.1 List Notifications  
**Endpoint:** `/notifications`  
**Method:** `GET`  
**Description:** Retrieve paginated notifications for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `page` (default: 1)  
- `limit` (default: 50)  
- `unreadOnly` (boolean, default: false)  

**Sample Success Response:**  
```json
{
  "notifications": [
    {
      "id": "notif_123",
      "type": "new_comment",
      "title": "New Comment",
      "body": "Shakti commented on your post.",
      "data": { "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d" },
      "read": false,
      "createdAt": "2025-12-08T10:25:00Z"
    }
  ],
  "total": 5,
  "unreadCount": 3
}
```
**Authorization:** User  

#### 7.11.2 Notification Count  
**Endpoint:** `/notifications/count`  
**Method:** `GET`  
**Description:** Get total and unread notification counts.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "total": 5,
  "unread": 3
}
```
**Authorization:** User  

#### 7.11.3 Mark Notifications as Read  
**Endpoint:** `/notifications/mark-read`  
**Method:** `POST`  
**Description:** Mark specific notifications as read.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "ids": ["notif_123", "notif_456"]
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "marked": 2
}
```
**Authorization:** User  

---

### 7.12 End-to-End Encrypted Chat (DMs)  

#### 7.12.1 Create Conversation  
**Endpoint:** `/chat/conversations`  
**Method:** `POST`  
**Description:** Start a new E2E encrypted conversation with another user.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b"
}
```
**Sample Success Response:**  
```json
{
  "conversationId": "77848c42-95c1-406c-8e38-6c76971fc0d6",
  "participants": ["4e91b81e-a282-46da-a4e4-e7eeab503248", "a0c27eec-8b4f-42ed-9369-22f21b99bc2b"],
  "createdAt": "2025-12-08T10:30:00Z"
}
```
**Authorization:** User  

#### 7.12.2 List Conversations  
**Endpoint:** `/chat/conversations`  
**Method:** `GET`  
**Description:** Retrieve all conversations for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "conversations": [
    {
      "id": "77848c42-95c1-406c-8e38-6c76971fc0d6",
      "participants": [
        {
          "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
          "displayName": "Shakti",
          "avatarPath": "/files/avatar123.png"
        }
      ],
      "lastMessage": {
        "type": "text",
        "preview": "Hello there...",
        "sentAt": "2025-12-08T10:35:00Z"
      },
      "unreadCount": 2
    }
  ]
}
```
**Authorization:** User  

#### 7.12.3 List Messages  
**Endpoint:** `/chat/conversations/{conversationId}/messages`  
**Method:** `GET`  
**Description:** Retrieve messages in a conversation.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `conversationId` (UUID)  
**Query Parameters:**  
- `before` (ISO timestamp, optional)  
- `limit` (default: 50)  

**Sample Success Response:**  
```json
{
  "messages": [
    {
      "id": "msg_abc",
      "type": "text",
      "ciphertext": "ENCRYPTED_META_JSON",
      "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "sentAt": "2025-12-08T10:35:00Z",
      "status": "delivered"
    }
  ],
  "hasMore": false
}
```
**Authorization:** User  

#### 7.12.4 Send Message  
**Endpoint:** `/chat/conversations/{conversationId}/messages`  
**Method:** `POST`  
**Description:** Send an encrypted message (text, image, file) in a conversation.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `conversationId` (UUID)  
**Request Body:**  
```json
{
  "type": "image",
  "ciphertext": "ENCRYPTED_META_JSON",
  "mediaUrl": "/files/enc_123.bin",
  "mediaMimeType": "application/octet-stream",
  "mediaSizeBytes": 234567
}
```
**Sample Success Response:**  
```json
{
  "messageId": "msg_xyz",
  "sentAt": "2025-12-08T10:40:00Z",
  "status": "sent"
}
```
**Authorization:** User  

---

### 7.13 Public Key Management (E2EE)  

#### 7.13.1 Upload Public Key  
**Endpoint:** `/users/keys`  
**Method:** `POST`  
**Description:** Upload a public key for E2E encrypted messaging.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "publicKey": "BASE64_OR_PEM",
  "algorithm": "x25519",
  "deviceId": "android-01"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "keyId": "key_123"
}
```
**Authorization:** User  

#### 7.13.2 Get My Keys  
**Endpoint:** `/users/keys/me`  
**Method:** `GET`  
**Description:** Retrieve public keys for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "keys": [
    {
      "keyId": "key_123",
      "publicKey": "BASE64_OR_PEM",
      "algorithm": "x25519",
      "deviceId": "android-01",
      "uploadedAt": "2025-12-08T10:45:00Z"
    }
  ]
}
```
**Authorization:** User  

#### 7.13.3 Get User Keys  
**Endpoint:** `/users/keys/{userId}`  
**Method:** `GET`  
**Description:** Retrieve public keys for another user (for E2E message encryption).  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:**  
```json
{
  "keys": [
    {
      "keyId": "key_456",
      "publicKey": "BASE64_OR_PEM",
      "algorithm": "x25519",
      "deviceId": "ios-02",
      "uploadedAt": "2025-12-07T15:00:00Z"
    }
  ]
}
```
**Authorization:** None (public, but rate-limited)  

---

### 7.14 File Storage  

#### 7.14.1 Upload File  
**Endpoint:** `/storage/upload`  
**Method:** `POST`  
**Description:** Upload a file (image, document, encrypted blob).  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: multipart/form-data`  
**Form Data:**  
- `file` (binary file, max 10 MB)  

**Sample Success Response:**  
```json
{
  "url": "/files/1765127392869-899130489.pdf",
  "sizeBytes": 123456,
  "mimeType": "application/pdf",
  "uploadedAt": "2025-12-08T10:50:00Z"
}
```
**Authorization:** User  

#### 7.14.2 Get File  
**Endpoint:** `/files/{filename}`  
**Method:** `GET`  
**Description:** Retrieve a file by its path.  
**Path Parameters:** `filename` (string)  
**Sample Response:** Binary file data with appropriate `Content-Type` header.  
**Authorization:** None (public files) or User (private files)  

---

### 7.15 Moderation  

#### 7.15.1 Report Content  
**Endpoint:** `/moderation/report`  
**Method:** `POST`  
**Description:** Report a post, comment, or user for moderation.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "targetType": "post",
  "targetId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "reasonCode": "spam",
  "reasonText": "Just testing moderation"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "reportId": "fb5174cf-09f9-4dc7-98ae-b8929acd61bd"
}
```
**Authorization:** User  

#### 7.15.2 View Pending Reports  
**Endpoint:** `/moderation/reports`  
**Method:** `GET`  
**Description:** Retrieve pending moderation reports (for moderators).  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `type` (optional: `post`, `comment`, `user`)  
- `page` (default: 1)  
- `limit` (default: 20)  

**Sample Success Response:**  
```json
{
  "reports": [
    {
      "id": "fb5174cf-09f9-4dc7-98ae-b8929acd61bd",
      "targetType": "post",
      "targetId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
      "reasonCode": "spam",
      "reasonText": "Just testing moderation",
      "reportedBy": "4e91b81e-a282-46da-a4e4-e7eeab503248",
      "reportedAt": "2025-12-08T11:00:00Z",
      "status": "pending"
    }
  ],
  "total": 12
}
```
**Authorization:** Moderator  

#### 7.15.3 Resolve Report  
**Endpoint:** `/moderation/reports/{reportId}/resolve`  
**Method:** `POST`  
**Description:** Resolve a moderation report with an action.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `reportId` (UUID)  
**Request Body:**  
```json
{
  "action": "remove_post",
  "note": "Testing removal"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "resolved": true,
  "actionTaken": "remove_post"
}
```
**Authorization:** Moderator  

---

### 7.16 Government Panel  

#### 7.16.1 List Posts (Govt View)  
**Endpoint:** `/govt/posts`  
**Method:** `GET`  
**Description:** Retrieve posts filtered by government jurisdiction (state/district).  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `state` (optional)  
- `district` (optional)  
- `status` (optional: `pending`, `in_progress`, `resolved`)  
- `page` (default: 1)  
- `limit` (default: 20)  

**Sample Success Response:**  
```json
{
  "posts": [
    {
      "id": "2d1061e3-01fb-4ba2-8ba7-b99c585ac934",
      "description": "Massive pothole...",
      "category": "road",
      "lat": 20.2961,
      "lng": 85.8245,
      "state": "Odisha",
      "district": "Bhubaneswar",
      "votes": 15,
      "comments": 3,
      "createdAt": "2025-12-08T10:15:00Z",
      "govtStatus": null,
      "govtNote": null
    }
  ],
  "total": 45
}
```
**Authorization:** Govt  

#### 7.16.2 Update Post Status (Govt)  
**Endpoint:** `/govt/posts/{postId}/status`  
**Method:** `POST`  
**Description:** Update government resolution status and add official note.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `postId` (UUID)  
**Request Body:**  
```json
{
  "govtStatus": "in_progress",
  "govtNote": "Work order issued."
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "updated": {
    "govtStatus": "in_progress",
    "govtNote": "Work order issued.",
    "updatedAt": "2025-12-08T11:10:00Z"
  }
}
```
**Authorization:** Govt  

---

### 7.17 Support Ticket System  

#### 7.17.1 Create Ticket  
**Endpoint:** `/support/tickets`  
**Method:** `POST`  
**Description:** Create a new support ticket.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "subject": "Issue with KYC",
  "category": "kyc",
  "message": "My KYC is stuck."
}
```
**Sample Success Response:**  
```json
{
  "ticketId": "b3c404d2-936d-41aa-af9f-904a26245737",
  "subject": "Issue with KYC",
  "status": "open",
  "createdAt": "2025-12-08T11:15:00Z"
}
```
**Authorization:** User  

#### 7.17.2 My Tickets  
**Endpoint:** `/support/tickets`  
**Method:** `GET`  
**Description:** Retrieve tickets created by the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `status` (optional: `open`, `pending`, `resolved`, `closed`)  
- `page` (default: 1)  
- `limit` (default: 20)  

**Sample Success Response:**  
```json
{
  "tickets": [
    {
      "id": "b3c404d2-936d-41aa-af9f-904a26245737",
      "subject": "Issue with KYC",
      "category": "kyc",
      "status": "open",
      "createdAt": "2025-12-08T11:15:00Z",
      "lastUpdated": "2025-12-08T11:15:00Z"
    }
  ],
  "total": 3
}
```
**Authorization:** User  

#### 7.17.3 View Ticket  
**Endpoint:** `/support/tickets/{ticketId}`  
**Method:** `GET`  
**Description:** Retrieve details and messages of a specific ticket.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `ticketId` (UUID)  
**Sample Success Response:**  
```json
{
  "id": "b3c404d2-936d-41aa-af9f-904a26245737",
  "subject": "Issue with KYC",
  "category": "kyc",
  "status": "open",
  "createdBy": "4e91b81e-a282-46da-a4e4-e7eeab503248",
  "assignedTo": null,
  "createdAt": "2025-12-08T11:15:00Z",
  "messages": [
    {
      "id": "msg_1",
      "senderId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
      "text": "My KYC is stuck.",
      "sentAt": "2025-12-08T11:15:00Z",
      "internal": false
    }
  ]
}
```
**Authorization:** User (own tickets) or Support  

#### 7.17.4 Reply to Ticket  
**Endpoint:** `/support/tickets/{ticketId}/messages`  
**Method:** `POST`  
**Description:** Add a message to a support ticket.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `ticketId` (UUID)  
**Request Body:**  
```json
{
  "text": "Any update please?"
}
```
**Sample Success Response:**  
```json
{
  "messageId": "msg_2",
  "sentAt": "2025-12-08T11:20:00Z"
}
```
**Authorization:** User (own tickets) or Support  

#### 7.17.5 Staff List Tickets  
**Endpoint:** `/support/staff/tickets`  
**Method:** `GET`  
**Description:** Retrieve all tickets (support staff view).  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `status` (optional)  
- `assignedTo` (optional: user ID)  
- `page` (default: 1)  
- `limit` (default: 50)  

**Sample Success Response:** Same as 7.17.2 but includes all tickets.  
**Authorization:** Support  

#### 7.17.6 Assign Ticket  
**Endpoint:** `/support/tickets/{ticketId}/assign`  
**Method:** `POST`  
**Description:** Assign a ticket to a support staff member.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `ticketId` (UUID)  
**Request Body:**  
```json
{
  "assignedToId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "assignedTo": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b"
}
```
**Authorization:** Support  

#### 7.17.7 Set Ticket Status  
**Endpoint:** `/support/tickets/{ticketId}/status`  
**Method:** `POST`  
**Description:** Update ticket status.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `ticketId` (UUID)  
**Request Body:**  
```json
{
  "status": "resolved"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "newStatus": "resolved"
}
```
**Authorization:** Support  

#### 7.17.8 Add Internal Note  
**Endpoint:** `/support/tickets/{ticketId}/internal-note`  
**Method:** `POST`  
**Description:** Add an internal note (visible only to support staff).  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `ticketId` (UUID)  
**Request Body:**  
```json
{
  "text": "User reported abuse, escalate if repeats."
}
```
**Sample Success Response:**  
```json
{
  "noteId": "note_123",
  "addedAt": "2025-12-08T11:25:00Z"
}
```
**Authorization:** Support  

---

### 7.18 Admin Panel  

#### 7.18.1 List Users  
**Endpoint:** `/admin/users`  
**Method:** `GET`  
**Description:** Retrieve all users with pagination and filtering.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `role` (optional)  
- `status` (optional: `active`, `disabled`, `banned`)  
- `page` (default: 1)  
- `limit` (default: 50)  

**Sample Success Response:**  
```json
{
  "users": [
    {
      "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "phone": "9999999999",
      "displayName": "Shakti",
      "username": "shakti_01",
      "roles": ["USER", "MODERATOR"],
      "status": "active",
      "createdAt": "2025-12-01T12:00:00Z",
      "lastActive": "2025-12-08T10:00:00Z"
    }
  ],
  "total": 1250
}
```
**Authorization:** Admin  

#### 7.18.2 Set User Role  
**Endpoint:** `/admin/users/{userId}/role`  
**Method:** `POST`  
**Description:** Add or remove a role for a user.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `userId` (UUID)  
**Request Body:**  
```json
{
  "role": "moderator"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "roles": ["USER", "MODERATOR"]
}
```
**Authorization:** Admin  

#### 7.18.3 Set User Status  
**Endpoint:** `/admin/users/{userId}/status`  
**Method:** `POST`  
**Description:** Update user account status (active, disabled, banned).  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `userId` (UUID)  
**Request Body:**  
```json
{
  "status": "banned"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "newStatus": "banned"
}
```
**Authorization:** Admin  

---

## 8. Key Workflow Explanations  

### 8.1 OTP-Based Authentication Flow  
1. User provides phone number via `/auth/request-otp`.  
2. System sends SMS OTP (simulated in development).  
3. User submits OTP via `/auth/verify-otp`.  
4. System returns JWT token for authenticated requests.  

### 8.2 Account Disable & Re-enable  
- User can disable account via `/users/me/disable`.  
- To re-enable, user must request OTP via `/auth/enable-request-otp` and verify via `/auth/enable-verify`.  
- Disabled accounts cannot log in or perform actions.  

### 8.3 Anonymous Posting Logic  
- User profile has `defaultAnonymous` setting.  
- When creating post, `anonymous` field overrides default.  
- Anonymous posts hide user identity in public feeds but are visible to moderators and government roles.  

### 8.4 Geo-Tagged Post Requirements  
All posts require:  
- `lat`, `lng` (coordinates)  
- `state`, `district`, `pincode` (location metadata)  
- Used for filtering, government jurisdiction mapping, and heatmaps.  

### 8.5 E2EE Messaging Flow (High-Level)  
1. Users upload public keys via `/users/keys`.  
2. To start chat, retrieve recipient's keys via `/users/keys/{userId}`.  
3. Encrypt message locally using recipient's public key.  
4. Send encrypted ciphertext via `/chat/conversations/{id}/messages`.  
5. Recipient decrypts locally using private key.  
- Server never sees plaintext messages.  

### 8.6 Moderation & Escalation Flow  
1. Users report content via `/moderation/report`.  
2. Moderators review pending reports via `/moderation/reports`.  
3. Moderator resolves with action (`remove_post`, `warn_user`, `dismiss`) via `/moderation/reports/{id}/resolve`.  
4. Repeated violations may escalate to admin review.  

### 8.7 Government Issue Resolution Workflow  
1. Govt officials view posts in their jurisdiction via `/govt/posts`.  
2. Update status (`pending` → `in_progress` → `resolved`) via `/govt/posts/{id}/status`.  
3. Add official notes for public transparency.  
4. Status changes trigger notifications to post author and voters.  

### 8.8 Support Ticket Escalation Workflow  
1. User creates ticket via `/support/tickets`.  
2. Support staff assigns ticket via `/support/tickets/{id}/assign`.  
3. Internal notes added via `/support/tickets/{id}/internal-note` for tracking.  
4. Status updated (`open` → `pending` → `resolved` → `closed`).  
5. Complex issues escalated to admin via internal notes.  

### 8.9 Admin Role Management  
- Admins can view all users via `/admin/users`.  
- Add/remove roles via `/admin/users/{id}/role`.  
- Modify user status (`active`, `disabled`, `banned`) via `/admin/users/{id}/status`.  
- Role changes are logged and require admin privileges.  

---

**Documentation End**  
*This API documentation is maintained by the FixMyIndia Platform Team. For inquiries, contact: api-support@fixmyindia.in*
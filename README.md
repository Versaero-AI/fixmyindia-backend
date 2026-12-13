# FixMyIndia – Civic Issue Reporting Platform  
**Production REST API Documentation**  
Version 2.2.0 | Last Updated: 2026-12-13  

---

## 1. Project Overview  
FixMyIndia is a civic-issue reporting and governance platform that enables citizens to report, track, and escalate infrastructure and public-service issues. The platform supports multi-role access (Citizen, Moderator, Government, Support, Admin), geo-tagged issue reporting, end-to-end encrypted messaging, KYC verification, and a full moderation and escalation workflow.  

This document describes the complete REST API specification for the FixMyIndia backend service.

**Realtime:** live updates (new reports on the map, comments/votes/confirmations, status changes, notifications, moderation queue, government assignment) are delivered over a separate WebSocket server using a versioned event envelope backed by a transactional outbox. The full contract — event catalogue, channel permissions, wire protocol and the snapshot → subscribe → resume recovery flow — is documented in **[docs/events.md](docs/events.md)**.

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
| `user`      | Standard citizen user. Can report issues, vote, comment, follow, chat.      |
| `moderator` | Can review reported content and moderate posts/comments.                    |
| `support`   | Handles user support tickets and platform assistance.                       |
| `govt`      | Government officials who can update issue status and add official notes.    |
| `admin`     | Full system access, including user role management and platform oversight.  |

Each user has exactly **one** role (stored lowercase in the `role` field). The JWT also carries a derived `roles` array (e.g. an `admin` gets `["USER","MODERATOR","SUPPORT","GOVT","ADMIN"]`) for client-side UI gating — but **the server always authorises from the database value**, so role changes take effect immediately without re-login.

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
All error responses use a single human-readable `error` field:  
```json
{
  "error": "Human-readable error description."
}
```
Rate-limit responses (429) follow the same shape. Unexpected server errors are returned as `{ "error": "INTERNAL_ERROR", "message": "..." }` (the `message` is omitted in production).

---

## 6. Rate Limiting & Security Notes  
- `POST /auth/request-otp` and `POST /auth/enable-request-otp`: **3 requests per 5 minutes per IP**.  
- All other `/auth/*` endpoints: **5 requests per minute per IP**.  
- `/storage/upload`, `POST /users/kyc` and `/admin/*`: **30 requests per 15 minutes per IP**.  
- OTPs expire after **5 minutes** and are invalidated after **5 wrong attempts** (HTTP 429).  
- All authenticated endpoints require a valid JWT.  
- File uploads are restricted to 10 MB per file.  
- CORS is restricted to the origins listed in the `CORS_ORIGINS` env var (comma-separated). The same list is the **WebSocket origin allowlist** — browser upgrades from other origins are rejected with HTTP 403.  
- `GET /realtime/snapshot`: **120 requests per 5 minutes per IP**.  
- WebSocket (`:4001`): **30 handshakes per 10 seconds per IP**, **120 frames per 10 seconds per socket**, **60 subscribe frames per minute per socket**, max **50 subscriptions** per socket, max **4 KB** per client frame (all tunable via `WS_*` env vars). Every subscribe/resume is re-authorised server-side against the database.  
- Secrets never appear in logs: connection URLs are credential-redacted at the logger level (`src/lib/redact.js`).  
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
  "service": "FixMyIndia API"
}
```
**Authorization:** None  

---

#### 7.1.2 Liveness & Readiness  
**Endpoints:** `GET /healthz`, `GET /readyz` (both API `:4000` and WebSocket `:4001`)  
**Description:** `/healthz` returns `200` while the process is alive. `/readyz` returns `200` only when the service can actually work (Redis `PING` within a timeout on both servers; database reachable for the API), otherwise `503`. Used by Docker healthchecks, PM2 and orchestrators.  

```json
{ "status": "ready", "checks": { "redis": "ok" } }
```
**Authorization:** None  

---

#### 7.1.3 Metrics  
**Endpoint:** `GET /metrics` (API)  
**Description:** Prometheus text format — request counts/latency, WebSocket connections and rejections, outbox publish/failure counters and gauges.  
**Authorization:** None (bind/firewall it, or put it behind your scraper's network policy)  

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
  "user": {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "phone": "9999999999",
    "displayName": "User9999",
    "role": "user",
    "status": "active"
  }
}
```
**Notes:** `phone` is normalised to a 10-digit Indian number (the `+91` / `0` prefix is stripped). OTPs expire after 5 minutes and are invalidated after 5 wrong attempts (429).  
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
**Sample Success Response:** (also logs the user in — returns a fresh token)  
```json
{
  "success": true,
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "user": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "status": "active" }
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
**Sample Success Response:** (the full user record, including `kyc` and `_count`)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "phone": "9999999999",
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/avatar123.png",
  "role": "user",
  "status": "active",
  "profileVisibility": "public",
  "defaultAnonymous": true,
  "createdAt": "2025-12-01T12:00:00Z",
  "kyc": null,
  "_count": { "posts": 4, "comments": 12, "votes": 30, "followers": 5, "following": 8 }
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
**Sample Success Response:** (the full updated user record)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "phone": "9999999999",
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/avatar123.png",
  "profileVisibility": "public",
  "defaultAnonymous": true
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
**Sample Success Response:** (public profile with follower counts)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/avatar123.png",
  "profileVisibility": "public",
  "status": "active",
  "createdAt": "2025-12-01T12:00:00Z",
  "_count": { "posts": 4, "followers": 5, "following": 8 }
}
```
**Authorization:** None (public)  

#### 7.3.5 Disable My Account  
**Endpoint:** `/users/me/disable`  
**Method:** `POST`  
**Description:** Disable the authenticated user's account.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "success": true,
  "user": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "status": "disabled" }
}
```
**Authorization:** User  

#### 7.3.6 Delete Account Request  
**Endpoint:** `/users/me/delete-request`  
**Method:** `POST`  
**Description:** Delete the authenticated user's account. The record is immediately anonymised (name, username, bio and avatar are cleared) and the status is set to `deleted`.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "success": true,
  "user": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "status": "deleted" }
}
```
**Notes:** There is currently **no grace period** — deletion takes effect immediately.  
**Authorization:** User  

---

### 7.4 KYC (Know Your Customer)  

#### 7.4.1 Submit KYC Request  
**Endpoint:** `/users/kyc`  
**Method:** `POST`  
**Description:** Submit KYC document for verification (smart OCR via provider).  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: multipart/form-data`  
**Form Data:**  
- `docType` (string: `aadhaar` | `pan` | `dl` | `voter` | `passport`)  
- `docNumber` (string)  
- `fullName` (string)  
- `file` (image/PDF of the document, max 10 MB)  

**Sample Success Response:** (verification is synchronous — result is returned immediately)  
```json
{
  "success": true,
  "kycId": "kyc_abc123",
  "status": "verified",
  "rejectionReason": null,
  "docType": "aadhaar",
  "fullName": "Shakti Biplab",
  "method": "smart_ocr",
  "provider": "cashfree",
  "verifiedAt": "2025-12-05T14:30:00Z",
  "aadhaarLast4": "1234",
  "nameOnDoc": "SHAKTI BIPLAB",
  "maskedDocNumber": "XXXX-XXXX-1234"
}
```
**Notes:** `status` is `verified` or `rejected`; when rejected, `rejectionReason` is one of `fraud_suspected` | `poor_image_quality` | `qr_invalid_or_missing` | `name_mismatch` | `aadhaar_number_mismatch` | `document_number_mismatch`.  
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
**Sample Success Response:** (the created consent record)  
```json
{
  "id": "consent_123",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "type": "terms",
  "version": "1.0",
  "accepted": true,
  "acceptedAt": "2025-12-01T10:00:00Z"
}
```
**Authorization:** User  

#### 7.5.2 List Consents  
**Endpoint:** `/users/consent`  
**Method:** `GET`  
**Description:** Retrieve all consent records for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:** (a raw array of consent records)  
```json
[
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
  "imageUrl": "/files/1765127392869-899130489.jpg",
  "description": "Massive pothole near main market, water filled and dangerous.",
  "category": "road",
  "lat": 20.2961,
  "lng": 85.8245,
  "state": "Odisha",
  "district": "Bhubaneswar",
  "pincode": "751001",
  "isAnonymous": false
}
```
**Notes:** `imageUrl` should be a path previously obtained from `POST /storage/upload`. Coordinates must be inside India. `isAnonymous` is optional — when omitted, the user's `defaultAnonymous` profile setting is used.  
**Sample Success Response:** (the full created post)  
```json
{
  "id": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "imageUrl": "/files/1765127392869-899130489.jpg",
  "description": "Massive pothole...",
  "category": "road",
  "lat": 20.2961,
  "lng": 85.8245,
  "state": "Odisha",
  "district": "Bhubaneswar",
  "pincode": "751001",
  "status": "active",
  "isAnonymous": false,
  "createdAt": "2025-12-08T10:15:00Z"
}
```
**Authorization:** User (KYC verified)  

#### 7.6.2 List Posts  
**Endpoint:** `/posts`  
**Method:** `GET`  
**Description:** Retrieve paginated list of posts (public feed).  
**Query Parameters:**  
- `offset` (default: 0)  
- `limit` (default: 20)  
- `state` (optional)  
- `district` (optional)  
- `sort` (optional: `recent`, default)  

**Sample Request:**  
```http
GET /posts?offset=0&limit=20&state=Odisha
```
**Sample Success Response:** (a raw array — no envelope)  
```json
[
  {
    "id": "d5e9f121-773d-40b9-8c70-5fef533d608d",
    "description": "Massive pothole...",
    "category": "road",
    "lat": 20.2961,
    "lng": 85.8245,
    "state": "Odisha",
    "district": "Bhubaneswar",
    "isAnonymous": false,
    "createdAt": "2025-12-08T10:15:00Z",
    "user": {
      "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "displayName": "Shakti",
      "avatarPath": "/files/avatar123.png"
    },
    "_count": { "votes": 15, "comments": 3 }
  }
]
```
**Notes:** Only posts with `status: "active"` are returned. For `isAnonymous` posts, `user` and `userId` are `null`.  
**Authorization:** None (public)  

#### 7.6.3 Get Specific Post  
**Endpoint:** `/posts/{postId}`  
**Method:** `GET`  
**Description:** Retrieve a single post by ID.  
**Path Parameters:** `postId` (UUID)  
**Sample Success Response:** (single post, same shape as list items)  
```json
{
  "id": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "description": "Massive pothole...",
  "category": "road",
  "lat": 20.2961,
  "lng": 85.8245,
  "state": "Odisha",
  "district": "Bhubaneswar",
  "isAnonymous": false,
  "createdAt": "2025-12-08T10:15:00Z",
  "user": {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "displayName": "Shakti",
    "avatarPath": "/files/avatar123.png"
  },
  "_count": { "votes": 15, "comments": 3 },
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
  "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "score": 16
}
```
**Notes:** `score` is the net total (+1 per upvote, −1 per downvote). Re-voting updates your previous vote.  
**Authorization:** User (KYC verified)  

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
**Sample Success Response:** (the created comment record)  
```json
{
  "id": "comment_123",
  "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "text": "I pass this road daily, super risky!",
  "status": "active",
  "createdAt": "2025-12-08T10:20:00Z"
}
```
**Authorization:** User (KYC verified)  

#### 7.8.2 View Comments for Post  
**Endpoint:** `/comments/post/{postId}`  
**Method:** `GET`  
**Description:** Retrieve all comments for a specific post.  
**Path Parameters:** `postId` (UUID)  
**Sample Success Response:** (a raw array of comment records)  
```json
[
  {
    "id": "comment_123",
    "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
    "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "text": "I pass this road daily, super risky!",
    "status": "active",
    "createdAt": "2025-12-08T10:20:00Z",
    "user": {
      "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "displayName": "Shakti",
      "username": "shakti_01",
      "avatarPath": "/files/avatar123.png"
    }
  }
]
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
**Sample Success Response:** (the created follow record)  
```json
{
  "followerId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
  "followingId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "createdAt": "2025-12-08T10:30:00Z"
}
```
**Notes:** Cannot follow yourself; blocked users cannot follow each other.  
**Authorization:** User (KYC verified)  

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
**Sample Success Response:** (a raw array of user objects)  
```json
[
  {
    "id": "4e91b81e-a282-46da-a4e4-e7eeab503248",
    "displayName": "Another User",
    "username": "user2",
    "avatarPath": "/files/avatar456.png",
    "createdAt": "2025-12-07T09:00:00Z"
  }
]
```
**Authorization:** User  

#### 7.9.4 List Users I Follow  
**Endpoint:** `/follow/following/me`  
**Method:** `GET`  
**Description:** Retrieve list of users the authenticated user follows.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:** (a raw array of user objects)  
```json
[
  {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "displayName": "Shakti",
    "username": "shakti_01",
    "avatarPath": "/files/avatar123.png",
    "createdAt": "2025-12-07T10:00:00Z"
  }
]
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
**Sample Success Response:** (the created block record)  
```json
{
  "blockerId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
  "blockedId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "createdAt": "2025-12-07T11:00:00Z"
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
**Sample Success Response:** (a raw array of user objects)  
```json
[
  {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "displayName": "Shakti",
    "username": "shakti_01"
  }
]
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
- `offset` (default: 0)  
- `limit` (default: 50)  
- `unreadOnly` (boolean, default: false)  

**Sample Success Response:** (a raw array of notification records)  
```json
[
  {
    "id": "notif_123",
    "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "type": "comment",
    "title": "New Comment",
    "body": "Shakti commented on your post.",
    "data": { "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d" },
    "isRead": false,
    "createdAt": "2025-12-08T10:25:00Z"
  }
]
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
  "updated": 2
}
```
**Notes:** With no `ids`, all unread notifications for the user are marked read.  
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
**Sample Success Response:** (the conversation record — an existing one is returned if already present)  
```json
{
  "id": "77848c42-95c1-406c-8e38-6c76971fc0d6",
  "createdAt": "2025-12-08T10:30:00Z",
  "updatedAt": "2025-12-08T10:30:00Z",
  "participants": [
    { "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "user": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "displayName": "Shakti" } },
    { "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248", "user": { "id": "4e91b81e-a282-46da-a4e4-e7eeab503248", "displayName": "Another User" } }
  ]
}
```
**Authorization:** User (KYC verified)  

#### 7.12.2 List Conversations  
**Endpoint:** `/chat/conversations`  
**Method:** `GET`  
**Description:** Retrieve all conversations for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:** (a raw array — one entry per conversation)  
```json
[
  {
    "id": "77848c42-95c1-406c-8e38-6c76971fc0d6",
    "otherUser": {
      "id": "4e91b81e-a282-46da-a4e4-e7eeab503248",
      "displayName": "Another User"
    },
    "lastMessage": {
      "id": "msg_abc",
      "conversationId": "77848c42-95c1-406c-8e38-6c76971fc0d6",
      "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "type": "text",
      "ciphertext": "ENCRYPTED_META_JSON",
      "createdAt": "2025-12-08T10:35:00Z"
    },
    "updatedAt": "2025-12-08T10:35:00Z"
  }
]
```
**Notes:** Sorted by most recent activity. `unreadCount` is not computed server-side.  
**Authorization:** User  

#### 7.12.3 List Messages  
**Endpoint:** `/chat/conversations/{conversationId}/messages`  
**Method:** `GET`  
**Description:** Retrieve messages in a conversation.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `conversationId` (UUID)  
**Query Parameters:**  
- `limit` (default: 50)  
- `offset` (default: 0)  

**Sample Success Response:** (a raw array, oldest first)  
```json
[
  {
    "id": "msg_abc",
    "conversationId": "77848c42-95c1-406c-8e38-6c76971fc0d6",
    "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "type": "text",
    "ciphertext": "ENCRYPTED_META_JSON",
    "mediaUrl": null,
    "mediaMimeType": null,
    "mediaSizeBytes": null,
    "createdAt": "2025-12-08T10:35:00Z",
    "sender": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "displayName": "Shakti" }
  }
]
```
**Notes:** Only conversation participants may read messages (403 otherwise).  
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
**Sample Success Response:** (the full created message record)  
```json
{
  "id": "msg_xyz",
  "conversationId": "77848c42-95c1-406c-8e38-6c76971fc0d6",
  "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "type": "image",
  "ciphertext": "ENCRYPTED_META_JSON",
  "mediaUrl": "/files/enc_123.bin",
  "mediaMimeType": "application/octet-stream",
  "mediaSizeBytes": 234567,
  "createdAt": "2025-12-08T10:40:00Z"
}
```
**Notes:** `ciphertext` is required. Other participants are notified in real time over WebSocket / MQTT.  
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
**Sample Success Response:** (the created key record)  
```json
{
  "id": "key_123",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "publicKey": "BASE64_OR_PEM",
  "algorithm": "x25519",
  "deviceId": "android-01",
  "isActive": true,
  "createdAt": "2025-12-08T10:45:00Z"
}
```
**Notes:** Uploading a new key with the same `deviceId` deactivates the previous one.  
**Authorization:** User  

#### 7.13.2 Get My Keys  
**Endpoint:** `/users/keys/me`  
**Method:** `GET`  
**Description:** Retrieve public keys for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:** (a raw array of active key records)  
```json
[
  {
    "id": "key_123",
    "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "publicKey": "BASE64_OR_PEM",
    "algorithm": "x25519",
    "deviceId": "android-01",
    "isActive": true,
    "createdAt": "2025-12-08T10:45:00Z"
  }
]
```
**Authorization:** User  

#### 7.13.3 Get User Keys  
**Endpoint:** `/users/keys/{userId}`  
**Method:** `GET`  
**Description:** Retrieve public keys for another user (for E2E message encryption).  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:** (a raw array of active key records — same shape as 7.13.2)  
```json
[
  {
    "id": "key_456",
    "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
    "publicKey": "BASE64_OR_PEM",
    "algorithm": "x25519",
    "deviceId": "ios-02",
    "isActive": true,
    "createdAt": "2025-12-07T15:00:00Z"
  }
]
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
  "path": "/files/1765127392869-899130489.pdf",
  "originalName": "document.pdf",
  "size": 123456,
  "mimeType": "application/pdf"
}
```
**Notes:** Use the returned `path` as `imageUrl` when creating posts.  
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
**Query Parameters:** None yet (returns all pending reports, oldest first).  

**Sample Success Response:** (a raw array of report records)  
```json
[
  {
    "id": "fb5174cf-09f9-4dc7-98ae-b8929acd61bd",
    "targetType": "post",
    "targetId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
    "reasonCode": "spam",
    "reasonText": "Just testing moderation",
    "reporterId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
    "status": "pending",
    "createdAt": "2025-12-08T11:00:00Z",
    "reporter": { "id": "4e91b81e-a282-46da-a4e4-e7eeab503248", "displayName": "Another User" }
  }
]
```
**Notes:** Returns only `pending` reports, oldest first (no pagination yet).  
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
**Notes:** Allowed actions: `approve_post` | `remove_post` (for posts) or `ban_user` (for users).  
**Sample Success Response:**  
```json
{
  "report": {
    "id": "fb5174cf-09f9-4dc7-98ae-b8929acd61bd",
    "status": "action_taken",
    "actionTaken": "remove_post",
    "handledById": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "handledAt": "2025-12-08T11:05:00Z"
  },
  "targetUpdated": { "id": "d5e9f121-773d-40b9-8c70-5fef533d608d", "status": "removed" }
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
- `status` (optional: moderation status — `active` (default), `removed`)  
- `govtStatus` (optional: `acknowledged`, `in_progress`, `resolved`, `rejected`)  
- `offset` (default: 0)  
- `limit` (default: 50)  

**Sample Success Response:** (a raw array of post records, same shape as §7.6.2 with `_count`)  
```json
[
  {
    "id": "2d1061e3-01fb-4ba2-8ba7-b99c585ac934",
    "description": "Massive pothole...",
    "category": "road",
    "lat": 20.2961,
    "lng": 85.8245,
    "state": "Odisha",
    "district": "Bhubaneswar",
    "status": "active",
    "createdAt": "2025-12-08T10:15:00Z",
    "govtStatus": null,
    "govtNote": null,
    "_count": { "votes": 15, "comments": 3 }
  }
]
```
**Notes:** Pagination uses `offset` / `limit` (default 50). `status` filters the moderation status (default `active`); `govtStatus` filters the government workflow status.  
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
**Notes:** Allowed values for `govtStatus`: `acknowledged` | `in_progress` | `resolved` | `rejected`.  
**Sample Success Response:** (the full updated post)  
```json
{
  "id": "2d1061e3-01fb-4ba2-8ba7-b99c585ac934",
  "govtStatus": "in_progress",
  "govtNote": "Work order issued.",
  "govtStatusUpdatedAt": "2025-12-08T11:10:00Z"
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
**Sample Success Response:** (the full created ticket, including its messages array)  
```json
{
  "id": "b3c404d2-936d-41aa-af9f-904a26245737",
  "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
  "subject": "Issue with KYC",
  "category": "kyc",
  "status": "open",
  "priority": "normal",
  "createdAt": "2025-12-08T11:15:00Z",
  "messages": [
    {
      "id": "msg_1",
      "senderId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
      "text": "My KYC is stuck.",
      "internal": false,
      "sentAt": "2025-12-08T11:15:00Z"
    }
  ]
}
```
**Notes:** `subject` must be at least 5 characters.  
**Authorization:** User  

#### 7.17.2 My Tickets  
**Endpoint:** `/support/tickets`  
**Method:** `GET`  
**Description:** Retrieve tickets created by the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:** None yet (returns all of the caller's tickets).  

**Sample Success Response:** (a raw array of ticket records, each with its `messages` array)  
```json
[
  {
    "id": "b3c404d2-936d-41aa-af9f-904a26245737",
    "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
    "subject": "Issue with KYC",
    "category": "kyc",
    "status": "open",
    "priority": "normal",
    "createdAt": "2025-12-08T11:15:00Z",
    "updatedAt": "2025-12-08T11:15:00Z",
    "messages": []
  }
]
```
**Notes:** Returns all of the caller's tickets (no pagination or status filter yet).  
**Authorization:** User  

#### 7.17.3 View Ticket  
**Endpoint:** `/support/tickets/{ticketId}`  
**Method:** `GET`  
**Description:** Retrieve details and messages of a specific ticket.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `ticketId` (UUID)  
**Sample Success Response:** (the full ticket, including `user`, `assignedTo` and `messages` with `sender`)  
```json
{
  "id": "b3c404d2-936d-41aa-af9f-904a26245737",
  "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
  "subject": "Issue with KYC",
  "category": "kyc",
  "status": "open",
  "assignedToId": null,
  "createdAt": "2025-12-08T11:15:00Z",
  "user": { "id": "4e91b81e-a282-46da-a4e4-e7eeab503248", "displayName": "Another User" },
  "assignedTo": null,
  "messages": [
    {
      "id": "msg_1",
      "senderId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
      "text": "My KYC is stuck.",
      "internal": false,
      "createdAt": "2025-12-08T11:15:00Z",
      "sender": { "id": "4e91b81e-a282-46da-a4e4-e7eeab503248", "displayName": "Another User", "role": "user" }
    }
  ]
}
```
**Notes:** Non-staff callers see only their own tickets (403 otherwise) and internal messages are filtered out.  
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
**Sample Success Response:** (the created message record)  
```json
{
  "id": "msg_2",
  "ticketId": "b3c404d2-936d-41aa-af9f-904a26245737",
  "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "text": "Any update please?",
  "internal": false,
  "createdAt": "2025-12-08T11:20:00Z"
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
- `unassignedOnly` (boolean)  
- `offset` (default: 0)  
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
**Sample Success Response:** (the full updated ticket)  
```json
{
  "id": "b3c404d2-936d-41aa-af9f-904a26245737",
  "assignedToId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "status": "in_progress"
}
```
**Notes:** `assignedToId` is optional — when omitted, the ticket is assigned to the caller. Assigning always sets `status` to `in_progress`.  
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
**Notes:** Allowed statuses: `open` | `in_progress` | `escalated` | `resolved` | `closed`.  
**Sample Success Response:** (the full updated ticket)  
```json
{
  "id": "b3c404d2-936d-41aa-af9f-904a26245737",
  "status": "resolved"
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
**Sample Success Response:** (the created internal note)  
```json
{
  "id": "note_123",
  "ticketId": "b3c404d2-936d-41aa-af9f-904a26245737",
  "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "text": "User reported abuse, escalate if repeats.",
  "internal": true,
  "createdAt": "2025-12-08T11:25:00Z"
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
- `status` (optional: `active`, `disabled`, `banned`, `suspended`, `deleted`)  
- `q` (optional: search phone / username / display name)  
- `offset` (default: 0)  
- `limit` (default: 50)  

**Sample Success Response:** (a raw array of user records — no envelope)  
```json
[
  {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "phone": "9999999999",
    "username": "shakti_01",
    "displayName": "Shakti",
    "role": "user",
    "status": "active",
    "createdAt": "2025-12-01T12:00:00Z"
  }
]
```
**Notes:** Pagination uses `offset` (default 0) and `limit` (default 50); `q` searches phone, username and display name.  
**Authorization:** Admin  

#### 7.18.2 Set User Role  
**Endpoint:** `/admin/users/{userId}/role`  
**Method:** `POST`  
**Description:** Set the user's single role.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `userId` (UUID)  
**Request Body:**  
```json
{
  "role": "moderator"
}
```
**Notes:** Allowed roles: `user` | `support` | `moderator` | `govt` | `admin` (lowercase).  
**Sample Success Response:** (the full updated user record)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "phone": "9999999999",
  "role": "moderator",
  "status": "active"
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
**Notes:** Allowed statuses: `active` | `banned` | `suspended` | `disabled` | `deleted`.  
**Sample Success Response:** (the full updated user record)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "phone": "9999999999",
  "role": "user",
  "status": "banned"
}
```
**Authorization:** Admin  

---

### 7.19 Device Push Tokens  

#### 7.19.1 Register Device  
**Endpoint:** `/devices/register`  
**Method:** `POST`  
**Description:** Register a push-notification device token for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "token": "DEVICE_PUSH_TOKEN",
  "platform": "android"
}
```
**Authorization:** User  

#### 7.19.2 Unregister Device  
**Endpoint:** `/devices/unregister`  
**Method:** `POST`  
**Description:** Remove a previously registered device token.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "token": "DEVICE_PUSH_TOKEN"
}
```
**Authorization:** User  

---

### 7.20 WhatsApp Admin (internal)  

- `GET /whatsapp/admin/status` — connection status  
- `POST /whatsapp/admin/reset` — reset the WhatsApp session  
- `GET /whatsapp/admin/qr` — fetch the QR code for pairing  

**Authorization:** Admin (all three)  

---

### 7.21 WebSocket Server  

A separate WebSocket server (`ws-server.js`, default port `4001`) delivers live events: new reports on the map, comments/votes/confirmations, status changes, notifications, moderation-queue updates and government assignment — without refreshing. The complete contract (event catalogue, channels, all frame types, recovery flow) lives in **[docs/events.md](docs/events.md)**; this section covers connecting and the basics.

**Connect (token, one of):**  
```text
ws://host:4001/?token=<JWT>                                  # legacy
Authorization: Bearer <JWT>                                  # native clients
Sec-WebSocket-Protocol: fixmyindia.v1, <JWT>                 # browsers (no custom headers)
```  
The server validates the JWT, re-reads the user's role/status from the database (never from the token), checks the `Origin` against `CORS_ORIGINS`, and replies with a `connected` frame. Close codes: `4001` no token, `4002` invalid token, `4004` unknown user, `4005` banned/deleted, `4006` disabled, `1001` server shutting down.

**Basic frames:**  
```jsonc
{ "type": "ping" }                                            → { "type": "pong", "ts": … }
{ "type": "subscribe", "scope": "district:Kanpur", "reqId": 1 }
                                                              → { "type": "subscribed", "scope": …, "lastEventId": "…", "reqId": 1 }
{ "type": "resume", "scope": "district:Kanpur", "lastEventId": "<cursor>", "limit": 50 }
                                                              → replayed event frames + { "type": "replayed", "count": …, "hasMore": …, "expired": … }
```  
Every socket is implicitly subscribed to its own `user:<userId>` channel, so existing clients keep receiving notifications unchanged. All other channels (`district:`, `state:`, `report:`, `conversation:`, `moderation:queue`) must be subscribed to explicitly and are authorised server-side — failures all return the same `denied` error so ids cannot be enumerated.

**Event frame:**  
```jsonc
{ "eventId": "…", "type": "report.voted", "version": 1, "occurredAt": "…",
  "actorId": "…", "entityType": "post", "entityId": "…", "scope": "district:Kanpur",
  "payload": { … }, "streamId": "1765612345678-0" }           // streamId = resume cursor
```  
`notification.created` arrives in the legacy shape (`{ type: "notification", id, title, body, data, sentAt, eventId }`).

**Recovery after a disconnect:** `GET /realtime/snapshot?scopes=…` (state + cursor) → `subscribe` → `resume` from the cursor → dedupe by `eventId`. See [docs/events.md §6](docs/events.md).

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
- When creating a post, the `isAnonymous` field overrides the default.  
- Anonymous posts hide user identity in public feeds (`user` and `userId` are `null`) but are visible to moderators and government roles.  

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
2. Update status (`acknowledged` → `in_progress` → `resolved` / `rejected`) via `/govt/posts/{id}/status`.  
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

### 8.10 Realtime Event Flow (snapshot → subscribe → resume)  
1. Client fetches `GET /realtime/snapshot?scopes=…` and applies each scope's `state` (the returned `cursor` is captured *before* the state is read, so nothing can fall in between).  
2. Client opens the WebSocket and sends `subscribe` for the same scopes (each is re-authorised server-side).  
3. Client sends `resume` per scope with `lastEventId = cursor` and applies the replayed events, deduplicating by `eventId` against the snapshot.  
4. Live events now arrive as event frames; each carries `streamId`, which becomes the next resume cursor.  
5. If the server answers `expired: true`, the retained window no longer contains the cursor — repeat from step 1 (re-snapshot) instead of skipping events.  

---

## 9. Local Development, Testing & Deployment  

```bash
npm install                     # requires --allow-git=all (baileys → libsignal)
cp .env.example .env            # set JWT_SECRET (openssl rand -hex 32), DATABASE_URL, REDIS_URL

npm run dev                     # API on :4000 (nodemon)
npm run dev:ws                  # WebSocket server on :4001

npm test                        # unit tests — no database required
npm run test:integration        # end-to-end tests — needs local Postgres + Redis
npm run bench                   # outbox drain + WS fan-out benchmark
```

Deployment options (never run migrations from multiple replicas — the compose stack uses a dedicated one-shot `migrate` service):

```bash
docker compose up -d --build                    # postgres, redis, mosquitto, migrate, api, ws
docker compose --profile worker up -d           # dedicated outbox worker
pm2 start ecosystem.config.cjs --env production # api + ws + worker under PM2
```

See [docs/events.md](docs/events.md) for the realtime architecture, event
catalogue and operational metrics.

---

**Documentation End**  
*This API documentation is maintained by the FixMyIndia Platform Team. For inquiries, contact: api-support@fixmyindia.in*
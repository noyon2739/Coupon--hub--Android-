
const express = require("express");
const crypto = require("crypto");
const admin = require("firebase-admin");
const { google } = require("googleapis");
const path = require("path");

// Firebase Admin initialization
admin.initializeApp({
  credential: admin.credential.applicationDefault(),
});

const db = admin.firestore();
const app = express();

app.use(express.json({ limit: "20kb" }));

// Android package name
const packageName = process.env.ANDROID_PACKAGE_NAME;

if (!packageName) {
  throw new Error("Set ANDROID_PACKAGE_NAME");
}

// Coin products
const coinProducts = Object.freeze({
  coupon_coins_10: 10,
  coupon_coins_50: 50,
  coupon_coins_100: 100,
  coupon_coins_200: 200,
  coupon_coins_400: 400,
});

// Google Play Publisher API
const publisher = google.androidpublisher({
  version: "v3",
  auth: new google.auth.GoogleAuth({
    scopes: [
      "https://www.googleapis.com/auth/androidpublisher",
    ],
  }),
});

// Purchase token hash
function tokenDocId(purchaseToken) {
  return crypto
    .createHash("sha256")
    .update(purchaseToken)
    .digest("hex");
}

// User authentication
async function requireUser(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const match = header.match(/^Bearer (.+)$/);

    if (!match) {
      return res.status(401).json({
        error: "Missing Firebase ID token",
      });
    }

    const decoded = await admin.auth().verifyIdToken(match[1]);

    req.uid = decoded.uid;

    const userSnap = await db
      .collection("users")
      .doc(decoded.uid)
      .get();

    if (
      userSnap.exists &&
      userSnap.data().suspended === true
    ) {
      return res.status(403).json({
        error: "Account suspended",
      });
    }

    next();

  } catch (error) {
    console.error("User authentication error:", error);

    return res.status(401).json({
      error: "Invalid or expired authentication token",
    });
  }
}
// Home route
app.get("/", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "CouponHub Backend is running successfully!",
    service: "CouponHub Billing API",
    status: "Online"
  });
});

// Health check
app.get("/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    status: "healthy"
  });
});
// Google Play coin purchase verification
app.post(
  "/api/coins/verify-play-purchase",
  requireUser,
  async (req, res) => {
    try {
      const { productId, purchaseToken } = req.body || {};

      const coins = coinProducts[productId];

      if (
        !coins ||
        typeof purchaseToken !== "string" ||
        purchaseToken.length < 20
      ) {
        return res.status(400).json({
          error: "Invalid productId or purchaseToken",
        });
      }

      const settingsSnap = await db
        .collection("appSettings")
        .doc("global")
        .get();

      const settings = settingsSnap.exists
        ? settingsSnap.data()
        : {};

      if (settings.maintenance === true) {
        return res.status(503).json({
          error: "App is under maintenance",
        });
      }

      if (settings.coinsEnabled === false) {
        return res.status(403).json({
          error: "Coin purchases are disabled",
        });
      }

      const purchaseRef = db
        .collection("playCoinPurchases")
        .doc(tokenDocId(purchaseToken));

      const userRef = db
        .collection("users")
        .doc(req.uid);

      // Verify purchase with Google Play
      const googleResult =
        await publisher.purchases.products.get({
          packageName,
          productId,
          token: purchaseToken,
        });

      const purchase = googleResult.data;

      if (purchase.purchaseState !== 0) {
        return res.status(409).json({
          status:
            purchase.purchaseState === 2
              ? "PENDING"
              : "NOT_PURCHASED",
          error:
            "Purchase is not in PURCHASED state; no Coins credited.",
        });
      }

      if (
        purchase.productId &&
        purchase.productId !== productId
      ) {
        return res.status(400).json({
          error: "Product ID does not match verified purchase",
        });
      }

      // Secure and idempotent coin credit
      const result = await db.runTransaction(async (tx) => {
        const prior = await tx.get(purchaseRef);

        if (prior.exists) {
          const data = prior.data();

          if (
            data.uid !== req.uid ||
            data.productId !== productId
          ) {
            throw new Error(
              "PURCHASE_TOKEN_ALREADY_CLAIMED"
            );
          }

          return {
            alreadyCredited: true,
            coins: data.coins,
          };
        }

        const userSnap = await tx.get(userRef);

        const currentBalance = Number(
          userSnap.exists
            ? userSnap.data().coinBalance || 0
            : 0
        );

        tx.set(purchaseRef, {
          uid: req.uid,
          productId,
          coins,
          purchaseTokenHash: tokenDocId(purchaseToken),
          orderId: purchase.orderId || null,
          creditedAt:
            admin.firestore.FieldValue.serverTimestamp(),
          status: "credited",
        });

        tx.set(
          userRef,
          {
            coinBalance: currentBalance + coins,
            updatedAt:
              admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return {
          alreadyCredited: false,
          coins,
        };
      });

      // Consume only if Google Play says it is not consumed
      if (purchase.consumptionState !== 1) {
        try {
          await publisher.purchases.products.consume({
            packageName,
            productId,
            token: purchaseToken,
          });
        } catch (consumeError) {
          console.error(
            "Google Play consume failed:",
            consumeError.message
          );

          return res.status(202).json({
            status: "credited_consume_pending",
            credited: true,
            coins: result.coins,
            alreadyCredited: result.alreadyCredited,
            message:
              "Coins credited; Google Play consume needs attention.",
          });
        }
      }

      const balanceSnap = await userRef.get();

      return res.json({
        status: "verified",
        credited: true,
        coins: result.coins,
        alreadyCredited: result.alreadyCredited,
        coinBalance: Number(
          balanceSnap.data()?.coinBalance || 0
        ),
      });

    } catch (error) {
      if (
        error.message === "PURCHASE_TOKEN_ALREADY_CLAIMED"
      ) {
        return res.status(409).json({
          error:
            "Purchase token already belongs to another account",
        });
      }

      console.error(
        "Purchase verification error:",
        error.message
      );

      return res.status(500).json({
        error: "Could not verify purchase right now",
      });
    }
  }
);

// Public app settings
app.get("/api/app-config", async (_req, res) => {
  try {
    const snap = await db
      .collection("appSettings")
      .doc("global")
      .get();

    const d = snap.exists ? snap.data() : {};

    res.json({
      maintenance: d.maintenance === true,
      coinsEnabled: d.coinsEnabled !== false,
      couponsEnabled: d.couponsEnabled !== false,
      announcement: String(d.announcement || ""),
    });

} catch (error) {
    console.error("App config error:", error);

    res.status(500).json({
      error: "Could not load app config",
    });
  }
});
// Admin authentication
async function requireAdmin(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const match = header.match(/^Bearer (.+)$/);

    if (!match) {
      return res.status(401).json({
        error: "Sign in required",
      });
    }

    const decoded = await admin.auth().verifyIdToken(match[1]);

    if (decoded.admin !== true) {
      return res.status(403).json({
        error: "Admin access required",
      });
    }

    req.adminUid = decoded.uid;
    next();

  } catch (error) {
    return res.status(401).json({
      error: "Invalid or expired authentication token",
    });
  }
}

// Firebase public web configuration
app.get("/admin-config.js", (_req, res) => {
  const cfg = {
    apiKey: process.env.FIREBASE_WEB_API_KEY || "",
    authDomain: process.env.FIREBASE_AUTH_DOMAIN || "",
    projectId: process.env.FIREBASE_PROJECT_ID || "",
    appId: process.env.FIREBASE_WEB_APP_ID || "",
  };

  res
    .type("application/javascript")
    .send(
      `window.COUPONHUB_FIREBASE_CONFIG=${JSON.stringify(cfg)};`
    );
});

// Admin dashboard
app.get("/admin", (_req, res) => {
  res.sendFile(path.join(__dirname, "admin.html"));
});

// Admin settings
app.get("/api/admin/settings", requireAdmin, async (_req, res) => {
  try {
    const snap = await db
      .collection("appSettings")
      .doc("global")
      .get();

    res.json(
      snap.exists
        ? snap.data()
        : {
            maintenance: false,
            coinsEnabled: true,
            couponsEnabled: true,
            announcement: "",
          }
    );

  } catch (error) {
    res.status(500).json({
      error: "Could not load settings",
    });
  }
});

app.post("/api/admin/settings", requireAdmin, async (req, res) => {
  const {
    maintenance,
    coinsEnabled,
    couponsEnabled,
  } = req.body || {};

  const announcement = String(
    req.body?.announcement || ""
  ).trim().slice(0, 500);

  if (
    ![maintenance, coinsEnabled, couponsEnabled].every(
      (v) => typeof v === "boolean"
    )
  ) {
    return res.status(400).json({
      error: "All switches must be true/false",
    });
  }

  try {
    await db.collection("appSettings").doc("global").set(
      {
        maintenance,
        coinsEnabled,
        couponsEnabled,
        announcement,
        updatedBy: req.adminUid,
        updatedAt:
          admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    await db.collection("adminAudit").add({
      actor: req.adminUid,
      action: "app_settings_update",
      maintenance,
      coinsEnabled,
      couponsEnabled,
      at: admin.firestore.FieldValue.serverTimestamp(),
    });

    res.json({ ok: true });

  } catch (error) {
    res.status(500).json({
      error: "Could not save settings",
    });
  }
});

// Admin summary
app.get("/api/admin/summary", requireAdmin, async (_req, res) => {
  try {
    const [users, coupons, orders] = await Promise.all([
      db.collection("users").count().get(),
      db.collection("coupons").count().get(),
      db.collection("orders").count().get(),
    ]);

    res.json({
      users: users.data().count,
      coupons: coupons.data().count,
      orders: orders.data().count,
    });

  } catch (error) {
    res.status(500).json({
      error: "Could not load summary",
    });
  }
});

// Admin users list
app.get("/api/admin/users", requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(
      Math.max(Number(req.query.limit || 50), 1),
      100
    );

    const snap = await db
      .collection("users")
      .orderBy("updatedAt", "desc")
      .limit(limit)
      .get();

    res.json({
      users: snap.docs.map((d) => ({
        uid: d.id,
        ...d.data(),
      })),
    });

  } catch (error) {
    res.status(500).json({
      error: "Could not load users",
    });
  }
});

// Suspend or unsuspend user
app.post(
  "/api/admin/users/:uid/status",
  requireAdmin,
  async (req, res) => {
    const { suspended } = req.body || {};

    if (
      typeof suspended !== "boolean" ||
      req.params.uid === req.adminUid
    ) {
      return res.status(400).json({
        error: "Invalid status change",
      });
    }

    try {
      await db.collection("users").doc(req.params.uid).set(
        {
          suspended,
          updatedAt:
            admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      await db.collection("adminAudit").add({
        actor: req.adminUid,
        action: suspended
          ? "user_suspend"
          : "user_unsuspend",
        targetUid: req.params.uid,
        at: admin.firestore.FieldValue.serverTimestamp(),
      });

      res.json({ ok: true });

    } catch (error) {
      res.status(500).json({
        error: "Could not update user",
      });
    }
  }
);

// Admin coin adjustment
app.post(
  "/api/admin/users/:uid/coins",
  requireAdmin,
  async (req, res) => {
    const amount = Number(req.body?.amount);

    const reason = String(
      req.body?.reason || ""
    ).trim().slice(0, 240);

    if (
      !Number.isSafeInteger(amount) ||
      amount === 0 ||
      Math.abs(amount) > 1000000 ||
      !reason
    ) {
      return res.status(400).json({
        error:
          "Enter a non-zero whole coin amount (max 1,000,000) and reason",
      });
    }

    const userRef = db
      .collection("users")
      .doc(req.params.uid);

    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(userRef);

        const balance = Number(
          snap.exists
            ? snap.data().coinBalance || 0
            : 0
        );

        if (balance + amount < 0) {
          throw new Error("BALANCE_WOULD_BE_NEGATIVE");
        }

        tx.set(
          userRef,
          {
            coinBalance: balance + amount,
            updatedAt:
              admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        const auditRef = db
          .collection("adminAudit")
          .doc();

        tx.set(auditRef, {
          actor: req.adminUid,
          action: "coin_adjustment",
          targetUid: req.params.uid,
          amount,
          reason,
          balanceAfter: balance + amount,
          at: admin.firestore.FieldValue.serverTimestamp(),
        });
      });

      res.json({ ok: true });

    } catch (error) {
      res.status(
        error.message === "BALANCE_WOULD_BE_NEGATIVE"
          ? 400
          : 500
      ).json({
        error:
          error.message === "BALANCE_WOULD_BE_NEGATIVE"
            ? "Balance cannot be negative"
            : "Could not adjust balance",
      });
    }
  }
);

// Admin coupon list
app.get("/api/admin/coupons", requireAdmin, async (_req, res) => {
  try {
    const snap = await db
      .collection("coupons")
      .orderBy("createdAt", "desc")
      .limit(100)
      .get();

    res.json({
      coupons: snap.docs.map((d) => ({
        id: d.id,
        ...d.data(),
      })),
    });

  } catch (error) {
    res.status(500).json({
      error: "Could not load coupons",
    });
  }
});

// Create coupon
app.post("/api/admin/coupons", requireAdmin, async (req, res) => {
  const title = String(
    req.body?.title || ""
  ).trim().slice(0, 120);

  const description = String(
    req.body?.description || ""
  ).trim().slice(0, 1000);

  const active = req.body?.active !== false;

  if (!title) {
    return res.status(400).json({
      error: "Coupon title is required",
    });
  }

  try {
    const ref = await db.collection("coupons").add({
      title,
      description,
      active,
      createdBy: req.adminUid,
      createdAt:
        admin.firestore.FieldValue.serverTimestamp(),
    });

    await db.collection("adminAudit").add({
      actor: req.adminUid,
      action: "coupon_create",
      couponId: ref.id,
      at: admin.firestore.FieldValue.serverTimestamp(),
    });

    res.json({
      ok: true,
      id: ref.id,
    });

  } catch (error) {
    res.status(500).json({
      error: "Could not create coupon",
    });
  }
});

// Activate or deactivate coupon
app.post(
  "/api/admin/coupons/:id/status",
  requireAdmin,
  async (req, res) => {
    if (typeof req.body?.active !== "boolean") {
      return res.status(400).json({
        error: "active must be true/false",
      });
    }

    try {
      await db.collection("coupons")
        .doc(req.params.id)
        .update({
          active: req.body.active,
          updatedAt:
            admin.firestore.FieldValue.serverTimestamp(),
        });

      await db.collection("adminAudit").add({
        actor: req.adminUid,
        action: "coupon_status",
        couponId: req.params.id,
        active: req.body.active,
        at: admin.firestore.FieldValue.serverTimestamp(),
      });

      res.json({ ok: true });

    } catch (error) {
      res.status(500).json({
        error: "Could not update coupon",
      });
    }
  }
);

// Admin orders
app.get("/api/admin/orders", requireAdmin, async (_req, res) => {
  try {
    const snap = await db
      .collection("orders")
      .orderBy("createdAt", "desc")
      .limit(100)
      .get();

    res.json({
      orders: snap.docs.map((d) => ({
        id: d.id,
        ...d.data(),
      })),
    });

  } catch (error) {
    res.status(500).json({
      error: "Could not load orders",
    });
  }
});

// Start server - MUST BE AT THE END
const port = Number(process.env.PORT || 8080);

app.listen(port, () => {
  console.log(`Billing backend listening on ${port}`);
});

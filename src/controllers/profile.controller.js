import { pool } from "../db/index.js";
import { emitToAdmins, emitToUser } from "../socket.js";
import { notifyAdmins, notifyUserT } from "../services/notification.service.js";
import { MATCH_TTL_HOURS } from "../services/matchConfig.js";
import { createPhotoUploadTarget, isOwnPhotoUrl, moveUserPhotosToDeleted } from "../services/storage.service.js";

const MAX_PHOTOS = 6;
const MIN_PHOTOS = 3;
// ახალი username-ის ფორმატი: 3-30 სიმბოლო (ასოები, ციფრები, _ და .)
const USERNAME_REGEX = /^[\p{L}\p{N}_.]{3,30}$/u;
// სისტემის მიერ გაცემული დროებითი username-ის ფორმატი (user_ + 10 hex). მისი არჩევა აკრძალულია,
// რომ რეალური და დროებითი სახელები არ აერიოს.
const TEMP_USERNAME_REGEX = /^user_[0-9a-f]{10}$/i;
// ველები, რომლებიც pending_changes-ში {old,new} სახით ინახება
const DRAFT_FIELDS = ["full_name", "age", "birth_date", "bio", "gender"];
// ძებნის ფილტრები მოდერაციას არ საჭიროებს: ინახება მაშინვე და მოქმედებს დაუყოვნებლივ
const FILTER_FIELDS = ["looking_for", "search_radius", "min_age", "max_age"];
// ასაკი ყოველთვის დაბადების თარიღიდან ითვლება (birth_date-ის არარსებობისას ინახება age ველი)
const AGE_SQL = `COALESCE(DATE_PART('year', AGE(CURRENT_DATE, u.birth_date))::int, u.age)`;
const MAX_MESSAGE_LENGTH = 2000;
const REPORT_REASON_MAX = 100;
const REPORT_DETAILS_MAX = 1000;

const toId = (value) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

const cleanText = (value, max) => {
  if (value === undefined || value === null) return undefined;
  return String(value).trim().slice(0, max);
};

// ასაკი დაბადების თარიღიდან (YYYY-MM-DD). სერვერი UTC-შია, მომხმარებელი კი სხვა დროის სარტყელში: საღამოს/ღამით
// მისი "დღეს" სერვერისთვის ჯერ გუშინაა და 18 წელს დღეს შესრულებული ადამიანი 17-ად ჩაითვლებოდა.
// ამიტომ "დღევანდელ თარიღად" ვიღებთ დედამიწის ყველაზე წინ მყოფ სარტყელს (UTC+14): ვინც სადმე უკვე 18-ის არის, დაიშვება.
const AGE_CHECK_TZ_OFFSET_MS = 14 * 60 * 60 * 1000;
const ageFromBirthDate = (birthDate) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birthDate ?? ""));
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;

  const now = new Date(Date.now() + AGE_CHECK_TZ_OFFSET_MS);
  let age = now.getUTCFullYear() - y;
  const monthDiff = now.getUTCMonth() + 1 - m;
  if (monthDiff < 0 || (monthDiff === 0 && now.getUTCDate() < d)) age--;
  return age;
};

// შემოსული ველების გასუფთავება და ვალიდაცია. აბრუნებს { fields, photos } ან { error }
const sanitizeProfileInput = (body, userId, knownPhotoUrls = new Set()) => {
  const fields = {};

  const full_name = cleanText(body.full_name, 60);
  if (full_name !== undefined) {
    if (full_name.length < 2) return { error: "სახელი ძალიან მოკლეა" };
    fields.full_name = full_name;
  }

  if (body.birth_date !== undefined && body.birth_date !== null) {
    const age = ageFromBirthDate(body.birth_date);
    if (age === null) return { error: "დაბადების თარიღი არასწორია" };
    if (age < 18) return { error: "აპლიკაცია მხოლოდ 18+ მომხმარებლებისთვისაა" };
    if (age > 100) return { error: "დაბადების თარიღი არასწორია" };
    fields.birth_date = String(body.birth_date).slice(0, 10);
    fields.age = age; // ასაკი სერვერზე გამოითვლება
  } else if (body.age !== undefined && body.age !== null) {
    const age = Number(body.age);
    if (!Number.isInteger(age) || age < 18 || age > 100) {
      return { error: "ასაკი უნდა იყოს 18-დან 100-მდე" };
    }
    fields.age = age;
  }

  const bio = cleanText(body.bio, 500);
  if (bio !== undefined) fields.bio = bio;

  if (body.gender !== undefined) {
    const g = String(body.gender).toLowerCase();
    if (!["male", "female"].includes(g)) return { error: "სქესი არასწორია" };
    fields.gender = g;
  }

  if (body.looking_for !== undefined) {
    const g = String(body.looking_for).toLowerCase();
    if (!["male", "female", "both"].includes(g)) {
      return { error: "არჩეული სქესი არასწორია" };
    }
    fields.looking_for = g;
  }

  if (body.search_radius !== undefined && body.search_radius !== null) {
    const r = Number(body.search_radius);
    if (!Number.isInteger(r) || r < 1 || r > 20000) {
      return { error: "რადიუსი არასწორია" };
    }
    fields.search_radius = r;
  }

  let minAge = body.min_age;
  let maxAge = body.max_age;
  if (minAge !== undefined && minAge !== null) {
    minAge = Number(minAge);
    if (!Number.isInteger(minAge) || minAge < 18 || minAge > 100) {
      return { error: "მინიმალური ასაკი არასწორია" };
    }
    fields.min_age = minAge;
  }
  if (maxAge !== undefined && maxAge !== null) {
    maxAge = Number(maxAge);
    if (!Number.isInteger(maxAge) || maxAge < 18 || maxAge > 100) {
      return { error: "მაქსიმალური ასაკი არასწორია" };
    }
    fields.max_age = maxAge;
  }
  if (fields.min_age !== undefined && fields.max_age !== undefined && fields.min_age > fields.max_age) {
    return { error: "მინიმალური ასაკი მაქსიმალურზე დიდია" };
  }

  let photos;
  if (body.photos !== undefined) {
    if (!Array.isArray(body.photos)) return { error: "ფოტოების ფორმატი არასწორია" };
    if (body.photos.length > MAX_PHOTOS) {
      return { error: `მაქსიმუმ ${MAX_PHOTOS} ფოტოა დაშვებული` };
    }
    if (body.photos.length < MIN_PHOTOS) {
      return { error: `მინიმუმ ${MIN_PHOTOS} ფოტო აუცილებელია` };
    }
    photos = [];
    for (let i = 0; i < body.photos.length; i++) {
      const p = body.photos[i];
      if (!p || !(isOwnPhotoUrl(p.image_url, userId) || knownPhotoUrls.has(p.image_url))) {
        console.warn("PHOTO URL REJECTED:", {
          userId,
          url: String(p?.image_url).slice(0, 300),
        });
        return { error: "ფოტოს მისამართი არასწორია" };
      }
      photos.push({ image_url: p.image_url, position: i, is_main: i === 0 });
    }
  }

  return { fields, photos };
};

const PHOTO_TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

// ფოტოს ატვირთვის ბილეთი: აპი ამით ტვირთავს პირდაპირ Supabase Storage-ზე (anon key-ის გარეშე)
export const createPhotoUploadUrl = async (req, res) => {
  try {
    const ext = PHOTO_TYPES[req.body?.contentType];
    if (!ext) {
      return res.status(400).json({ message: "ფოტოს ფორმატი არასწორია (JPEG, PNG ან WebP)" });
    }
    const index = Number(req.body?.index);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_PHOTOS) {
      return res.status(400).json({ message: "ფოტოს ნომერი არასწორია" });
    }

    const target = await createPhotoUploadTarget(req.user.id, index, ext);
    res.json({ success: true, ...target });
  } catch (err) {
    console.error("PHOTO UPLOAD URL ERROR:", err);
    res.status(500).json({ message: "ატვირთვის მომზადება ვერ მოხერხდა" });
  }
};

// ლოკაციის განახლება
export const updateLocation = async (req, res) => {
  try {
    const userId = req.user.id;
    const latitude = Number(req.body?.latitude);
    const longitude = Number(req.body?.longitude);

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      return res.status(400).json({ error: "კოორდინატები არასწორია" });
    }

    await pool.query("UPDATE users SET latitude = $1, longitude = $2 WHERE id = $3", [latitude, longitude, userId]);
    res.json({ success: true });
  } catch (err) {
    console.error("UPDATE LOCATION ERROR:", err);
    res.status(500).json({ error: "Location update failed" });
  }
};

// უკვე შენახული (ძველი ან განხილვის მოლოდინში მყოფი) ფოტოები ისევ დასაშვებია
const loadKnownPhotoUrls = async (userId) => {
  try {
    const r = await pool.query(
      `SELECT image_url AS url FROM photos WHERE user_id = $1
       UNION
       SELECT e->>'image_url' AS url
       FROM users u,
            jsonb_array_elements(
              CASE WHEN jsonb_typeof(u.pending_changes::jsonb->'photos'->'new') = 'array'
                   THEN u.pending_changes::jsonb->'photos'->'new' ELSE '[]'::jsonb END
            ) e
       WHERE u.id = $1`,
      [userId],
    );
    return new Set(r.rows.map((x) => x.url).filter(Boolean));
  } catch (err) {
    console.error("LOAD KNOWN PHOTOS ERROR:", err);
    return new Set();
  }
};

export const updateProfile = async (req, res) => {
  const known = req.body?.photos !== undefined ? await loadKnownPhotoUrls(req.user.id) : new Set();
  const parsed = sanitizeProfileInput(req.body || {}, req.user.id, known);
  if (parsed.error) {
    return res.status(400).json({ success: false, message: parsed.error });
  }
  const { fields, photos } = parsed;

  const client = await pool.connect();
  try {
    const userId = req.user.id;
    const isAdmin = req.user.is_admin;
    const authUsername = req.user.username;

    await client.query("BEGIN");

    if (isAdmin) {
      let removedUrls = [];
      const keys = Object.keys(fields);
      if (keys.length > 0) {
        const sets = keys.map((k, i) => `${k} = $${i + 1}`);
        await client.query(
          `UPDATE users SET ${sets.join(", ")},
             status = 'approved',
             pending_changes = NULL,
             rejection_reasons = '{}'::jsonb
           WHERE id = $${keys.length + 1}`,
          [...keys.map((k) => fields[k]), userId],
        );
      }

      if (photos) {
        const oldRes = await client.query("SELECT image_url FROM photos WHERE user_id = $1", [userId]);
        const keep = new Set(photos.map((p) => p.image_url));
        removedUrls = oldRes.rows.map((r) => r.image_url).filter((u) => !keep.has(u));
        await client.query("DELETE FROM photos WHERE user_id = $1", [userId]);
        for (const p of photos) {
          await client.query("INSERT INTO photos (user_id, image_url, position, is_main) VALUES ($1, $2, $3, $4)", [
            userId,
            p.image_url,
            p.position,
            p.is_main,
          ]);
        }
      }

      const me = await client.query("SELECT * FROM users WHERE id = $1", [userId]);
      await client.query("COMMIT");
      await moveUserPhotosToDeleted(userId, removedUrls);
      const { password_hash, ...safe } = me.rows[0];
      return res.status(200).json({ success: true, data: safe });
    }

    // ფილტრის ველები (სქესი, რადიუსი, ასაკი) პირდაპირ ინახება, მოდერაციის გარეშე
    const filterKeys = Object.keys(fields).filter((k) => FILTER_FIELDS.includes(k));
    if (filterKeys.length > 0) {
      const sets = filterKeys.map((k, i) => `${k} = $${i + 1}`);
      await client.query(`UPDATE users SET ${sets.join(", ")} WHERE id = $${filterKeys.length + 1}`, [
        ...filterKeys.map((k) => fields[k]),
        userId,
      ]);
    }
    const draftFields = Object.fromEntries(Object.entries(fields).filter(([k]) => !FILTER_FIELDS.includes(k)));

    const currentUserRes = await client.query(
      "SELECT full_name, age, birth_date, bio, gender, looking_for, search_radius, min_age, max_age, pending_changes, status FROM users WHERE id = $1 FOR UPDATE",
      [userId],
    );
    const currentUser = currentUserRes.rows[0] || {};

    const currentPhotosRes = await client.query(
      "SELECT image_url, position, is_main FROM photos WHERE user_id = $1 ORDER BY position ASC",
      [userId],
    );
    const currentPhotos = currentPhotosRes.rows.map((p, i) => ({
      image_url: p.image_url,
      position: i,
      is_main: i === 0,
    }));

    const changes = {};
    for (const key of Object.keys(draftFields)) {
      let oldVal = currentUser[key];
      if (key === "birth_date" && oldVal instanceof Date) {
        oldVal = oldVal.toISOString().slice(0, 10);
      }
      if (String(draftFields[key]) !== String(oldVal ?? "")) {
        changes[key] = { old: currentUser[key] ?? null, new: draftFields[key] };
      }
    }

    if (photos) {
      if (JSON.stringify(photos) !== JSON.stringify(currentPhotos)) {
        changes.photos = { old: currentPhotos, new: photos };
      }
    }

    const pendingJson = Object.keys(changes).length > 0 ? JSON.stringify(changes) : null;

    // დამტკიცებული მომხმარებელი ცვლილების გარეშე "შენახვას" აჭერს: სტატუსს არ ვეხებით,
    // რომ ტყუილად არ დაიმალოს პროფილი და ადმინთან არ გაჩნდეს ცარიელი განაცხადი.
    if (!pendingJson && currentUser.status === "approved") {
      const same = await client.query(
        `SELECT id, username, email, full_name, bio, gender, looking_for, age, birth_date, search_radius, min_age, max_age, status, is_admin
         FROM users WHERE id = $1`,
        [userId],
      );
      await client.query("COMMIT");
      return res.status(200).json({ success: true, data: same.rows[0] });
    }

    const userResult = await client.query(
      `UPDATE users
       SET status = 'pending',
           pending_changes = $1,
           rejection_reasons = '{}'::jsonb,
           review_locked_by = NULL,
           review_locked_at = NULL
       WHERE id = $2
       RETURNING id, username, email, full_name, bio, gender, looking_for, age, birth_date, search_radius, min_age, max_age, status, is_admin`,
      [pendingJson, userId],
    );
    await client.query("COMMIT");

    // წინა (ჯერ დაუდასტურებელი) განაცხადის ფოტოები, რომლებიც აღარ გვჭირდება
    const prevPendingUrls = (currentUser.pending_changes?.photos?.new || []).map((p) => p?.image_url);
    const stillNeeded = new Set([
      ...currentPhotos.map((p) => p.image_url),
      ...(changes.photos?.new || []).map((p) => p.image_url),
    ]);
    await moveUserPhotosToDeleted(
      userId,
      prevPendingUrls.filter((u) => u && !stillNeeded.has(u)),
    );

    emitToAdmins("review_lock_changed", {
      userId,
      lockedBy: null,
      changed: true,
    });

    notifyAdmins(
      "ახალი განაცხადი 📝",
      `მომხმარებელმა (${fields.full_name || authUsername}) განაახლა პროფილი და ელოდება დადასტურებას.`,
      { type: "PENDING_USER", userId },
    );

    return res.status(200).json({ success: true, data: userResult.rows[0] });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Update Profile Error:", error);
    res.status(500).json({ success: false, message: "პროფილის განახლება ვერ მოხერხდა" });
  } finally {
    client.release();
  }
};

const USERNAME_FORMAT_MESSAGE = "მომხმარებლის სახელი უნდა იყოს 3-30 სიმბოლო (ასოები, ციფრები, _ და .)";
const USERNAME_TAKEN_MESSAGE = "ეს მომხმარებლის სახელი დაკავებულია";

// username სწორი ფორმატისაა და სისტემის დროებით სახელს არ ჰგავს
const isValidUsernameFormat = (username) => USERNAME_REGEX.test(username) && !TEMP_USERNAME_REGEX.test(username);

// დაკავებულია, თუ სხვა მომხმარებელს აქვს ან წაშლილი ანგარიშის არქივშია (login წაშლილი username-ით შესვლას კრძალავს)
const isUsernameTaken = async (db, username, selfId) => {
  const r = await db.query(
    `SELECT (
       EXISTS (SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) AND id <> $2)
       OR EXISTS (SELECT 1 FROM deleted_users WHERE LOWER(username) = LOWER($1))
     ) AS taken`,
    [username, selfId],
  );
  return r.rows[0]?.taken === true;
};

// GET /profile/check-username?username=...
// ონბორდინგის პირველ ეტაპზე "გაგრძელებამდე" მოწმდება, თავისუფალია თუ არა სახელი.
// საბოლოო გარანტია მაინც POST /profile/onboarding-ში unique ინდექსია (პარალელური მოთხოვნებისგან).
export const checkUsername = async (req, res) => {
  try {
    const username = typeof req.query?.username === "string" ? req.query.username.trim() : "";
    if (!isValidUsernameFormat(username)) {
      return res.json({ available: false, reason: "invalid", message: USERNAME_FORMAT_MESSAGE });
    }
    const taken = await isUsernameTaken(pool, username, req.user.id);
    if (taken) {
      return res.json({ available: false, reason: "taken", message: USERNAME_TAKEN_MESSAGE });
    }
    return res.json({ available: true });
  } catch (err) {
    console.error("CHECK USERNAME ERROR:", err);
    res.status(500).json({ message: "შემოწმება ვერ მოხერხდა" });
  }
};

// POST /profile/onboarding
// ონბორდინგის ბოლო ეტაპი: username + პროფილი + ფილტრები + ფოტოები (მინიმუმ 3) ერთი ატომარული მოთხოვნით.
// მონაცემები მოდერაციაში ისევე გადადის, როგორც ჩვეულებრივი განახლებისას (pending_changes), ამიტომ
// ადმინის ეკრანები და დამტკიცების ლოგიკა უცვლელია. ადმინის ანგარიში მაშინვე დამტკიცდება.
export const completeOnboarding = async (req, res) => {
  const userId = req.user.id;
  const isAdmin = req.user.is_admin;

  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  if (!isValidUsernameFormat(username)) {
    return res.status(400).json({ success: false, code: "USERNAME_INVALID", message: USERNAME_FORMAT_MESSAGE });
  }

  const known = await loadKnownPhotoUrls(userId);
  const parsed = sanitizeProfileInput(req.body || {}, userId, known);
  if (parsed.error) {
    return res.status(400).json({ success: false, message: parsed.error });
  }
  const { fields, photos } = parsed;

  const required = ["full_name", "birth_date", "gender", "looking_for", "min_age", "max_age", "search_radius"];
  const missing = required.filter((k) => fields[k] === undefined);
  if (missing.length > 0 || !photos) {
    return res.status(400).json({
      success: false,
      code: "INCOMPLETE",
      message: "ყველა ეტაპი უნდა იყოს შევსებული",
    });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const cur = await client.query("SELECT onboarding_done FROM users WHERE id = $1 FOR UPDATE", [userId]);
    if (cur.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "მომხმარებელი ვერ მოიძებნა" });
    }
    if (cur.rows[0].onboarding_done) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        success: false,
        code: "ALREADY_ONBOARDED",
        message: "პროფილი უკვე გაგზავნილია",
      });
    }

    if (await isUsernameTaken(client, username, userId)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ success: false, code: "USERNAME_TAKEN", message: USERNAME_TAKEN_MESSAGE });
    }

    let result;
    if (isAdmin) {
      // ადმინს დადასტურება არ სჭირდება: ყველაფერი პირდაპირ ინახება
      const keys = Object.keys(fields);
      const sets = keys.map((k, i) => `${k} = $${i + 3}`);
      result = await client.query(
        `UPDATE users SET username = $1, onboarding_done = true, ${sets.join(", ")},
           status = 'approved', pending_changes = NULL, rejection_reasons = '{}'::jsonb
         WHERE id = $2
         RETURNING id, username, email, status, is_admin, onboarding_done`,
        [username, userId, ...keys.map((k) => fields[k])],
      );
      await client.query("DELETE FROM photos WHERE user_id = $1", [userId]);
      for (const p of photos) {
        await client.query("INSERT INTO photos (user_id, image_url, position, is_main) VALUES ($1, $2, $3, $4)", [
          userId,
          p.image_url,
          p.position,
          p.is_main,
        ]);
      }
    } else {
      const draft = {};
      for (const [k, v] of Object.entries(fields)) {
        if (!FILTER_FIELDS.includes(k)) draft[k] = { old: null, new: v };
      }
      draft.photos = { old: [], new: photos };

      result = await client.query(
        `UPDATE users
         SET username = $1,
             onboarding_done = true,
             looking_for = $2,
             search_radius = $3,
             min_age = $4,
             max_age = $5,
             status = 'pending',
             pending_changes = $6,
             rejection_reasons = '{}'::jsonb,
             review_locked_by = NULL,
             review_locked_at = NULL
         WHERE id = $7
         RETURNING id, username, email, status, is_admin, onboarding_done`,
        [
          username,
          fields.looking_for,
          fields.search_radius,
          fields.min_age,
          fields.max_age,
          JSON.stringify(draft),
          userId,
        ],
      );
    }

    await client.query("COMMIT");

    if (!isAdmin) {
      emitToAdmins("review_lock_changed", { userId, lockedBy: null, changed: true });
      notifyAdmins(
        "ახალი განაცხადი 📝",
        `ახალმა მომხმარებელმა (${fields.full_name || username}) შეავსო პროფილი და ელოდება დადასტურებას.`,
        { type: "PENDING_USER", userId },
      );
    }

    const row = result.rows[0];
    return res.status(200).json({
      success: true,
      data: {
        id: row.id,
        username: row.username,
        status: row.status,
        is_admin: row.is_admin,
        is_complete: true,
      },
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    // პარალელური მოთხოვნით იგივე username-ის დაკავება: unique ინდექსი იჭერს
    if (error.code === "23505") {
      return res.status(409).json({ success: false, code: "USERNAME_TAKEN", message: USERNAME_TAKEN_MESSAGE });
    }
    console.error("ONBOARDING ERROR:", error);
    res.status(500).json({ success: false, message: "პროფილის გაგზავნა ვერ მოხერხდა" });
  } finally {
    client.release();
  }
};

export const getMe = async (req, res) => {
  try {
    const userId = req.user.id;

    const userResult = await pool.query(
      "SELECT id, username, email, full_name, bio, gender, looking_for, age, birth_date, search_radius, min_age, max_age, interests, latitude, longitude, is_admin, status, rejection_reasons, onboarding_done FROM users WHERE id=$1",
      [userId],
    );

    const photosResult = await pool.query(
      "SELECT image_url, position, is_main FROM photos WHERE user_id=$1 ORDER BY position ASC",
      [userId],
    );

    const user = userResult.rows[0];
    let photos = photosResult.rows;

    if (!user) {
      return res.status(404).json({ error: "მომხმარებელი ვერ მოიძებნა" });
    }

    // უარყოფილი განაცხადის "დრაფტი": მომხმარებელი settings-ში ხედავს იმას, რაც თვითონ გამოგზავნა
    // (წითელი ჩარჩოებით), ამიტომ მხოლოდ ხარვეზიანი ნაწილის შეცვლა სჭირდება.
    // განხილვის მოლოდინში (pending) მყოფი მომხმარებელიც ხედავს იმას, რაც გაგზავნა, თორემ ახალ მომხმარებელს
    // (რომლის მონაცემები დადასტურებამდე მხოლოდ pending_changes-შია) ცარიელი ფორმა დახვდებოდა.
    // is_draft მხოლოდ უარყოფილზეა true: FE მას "გასასწორებელი" ბანერისთვის იყენებს.
    let isDraft = false;
    if (user.status === "rejected" || user.status === "pending") {
      const draftRes = await pool.query("SELECT pending_changes FROM users WHERE id = $1", [userId]);
      let changes = draftRes.rows[0]?.pending_changes;
      if (typeof changes === "string") {
        try {
          changes = JSON.parse(changes);
        } catch {
          changes = null;
        }
      }
      if (changes && typeof changes === "object") {
        for (const f of DRAFT_FIELDS) {
          if (changes[f] && changes[f].new !== undefined) user[f] = changes[f].new;
        }
        const draftPhotos = changes.photos?.new;
        if (Array.isArray(draftPhotos) && draftPhotos.length > 0) {
          photos = draftPhotos
            .filter((p) => p?.image_url)
            .map((p, i) => ({
              image_url: p.image_url,
              position: p.position ?? i,
              is_main: (p.position ?? i) === 0,
            }));
        }
        isDraft = user.status === "rejected";
      }
    }

    // is_complete = ონბორდინგი გავლილია. აპის NavigationGuard სწორედ ამით წყვეტს, ონბორდინგზე გადაიყვანოს თუ არა.
    res.json({
      ...user,
      photos,
      is_draft: isDraft,
      is_complete: !!user.onboarding_done,
    });
  } catch (err) {
    console.error("GET_ME ERROR:", err);
    res.status(500).json({ error: "შეცდომა მონაცების წამოღებისას" });
  }
};

// გამორიცხავს ორმხრივად დაბლოკილ, დისლაიქებულ და დაბანილ იუზერებს + პაგინაცია
export const getDiscovery = async (req, res) => {
  try {
    const userId = req.user.id;
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 30, 1), 50);
    const offset = Math.max(parseInt(req.query.offset) || 0, 0);

    const meResult = await pool.query(
      "SELECT latitude, longitude, search_radius, min_age, max_age, looking_for, gender FROM users WHERE id = $1",
      [userId],
    );
    const me = meResult.rows[0];

    if (!me || me.latitude === null || me.longitude === null) return res.json([]);

    const radius = Number(me.search_radius) || 50;
    const minAge = me.min_age ?? 18;
    const maxAge = me.max_age ?? 100;
    const lookingFor = me.looking_for || "female";

    const discoveryResult = await pool.query(
      `WITH filtered_users AS (
          SELECT u.id, u.full_name, ${AGE_SQL} AS age, u.bio, u.interests,
            (6371 * acos(
                LEAST(1, GREATEST(-1,
                  cos(radians($2::float8)) * cos(radians(u.latitude::float8)) * cos(radians(u.longitude::float8) - radians($3::float8))
                  + sin(radians($2::float8)) * sin(radians(u.latitude::float8))
                ))
            )) AS distance
          FROM users u
          WHERE u.id != $1
          AND ${AGE_SQL} BETWEEN $5 AND $6
          AND ($7 = 'both' OR u.gender = $7)
          AND ($10::text IS NULL OR u.looking_for = 'both' OR u.looking_for = $10)
          AND u.status = 'approved'
          AND COALESCE(u.is_banned, false) = false
          AND u.latitude IS NOT NULL
          AND u.longitude IS NOT NULL
          AND u.latitude::float8 BETWEEN $2::float8 - ($4::float8 / 111.0) AND $2::float8 + ($4::float8 / 111.0)
          AND NOT EXISTS (SELECT 1 FROM likes l WHERE l.from_user_id = $1 AND l.to_user_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM dislikes d WHERE d.from_user_id = $1 AND d.to_user_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1))
      )
      SELECT f.id, f.full_name, f.age, f.bio, f.interests,
             GREATEST(1, CEIL(f.distance))::int AS distance,
             COALESCE(
               JSON_AGG(JSON_BUILD_OBJECT('image_url', p.image_url, 'position', p.position, 'is_main', p.is_main) ORDER BY p.position ASC)
               FILTER (WHERE p.id IS NOT NULL), '[]'
             ) AS photos
      FROM filtered_users f
      LEFT JOIN photos p ON f.id = p.user_id
      WHERE f.distance <= $4
      GROUP BY f.id, f.full_name, f.age, f.bio, f.interests, f.distance
      ORDER BY f.distance ASC, f.id ASC
      LIMIT $8 OFFSET $9`,
      [userId, me.latitude, me.longitude, radius, minAge, maxAge, lookingFor, limit, offset, me.gender || null],
    );
    res.json(discoveryResult.rows);
  } catch (err) {
    console.error("Discovery error:", err);
    res.status(500).json({ error: "მონაცემების წამოღება ვერ მოხერხდა" });
  }
};

export const getMatches = async (req, res) => {
  try {
    const userId = req.user.id;
    const matchesResult = await pool.query(
      `SELECT u.id, u.full_name, p.image_url AS main_photo, m.matched_at,
              CASE WHEN msg.created_at IS NULL
                   THEN m.matched_at + make_interval(hours => $2::int) END AS expires_at,
              msg.text AS last_message_text, msg.created_at AS last_message_at,
              COALESCE(unread.count, 0)::int AS unread_count
       FROM matches m
       JOIN users u ON u.id = CASE WHEN m.user1_id = $1 THEN m.user2_id ELSE m.user1_id END
       LEFT JOIN LATERAL (
         SELECT image_url FROM photos WHERE user_id = u.id
         ORDER BY is_main DESC, position ASC LIMIT 1
       ) p ON true
       LEFT JOIN LATERAL (
         SELECT text, created_at FROM messages
         WHERE (sender_id = $1 AND receiver_id = u.id) OR (sender_id = u.id AND receiver_id = $1)
         ORDER BY created_at DESC LIMIT 1
       ) msg ON true
       LEFT JOIN (
         SELECT sender_id, COUNT(*) AS count FROM messages
         WHERE receiver_id = $1 AND is_read = FALSE GROUP BY sender_id
       ) unread ON unread.sender_id = u.id
       WHERE (m.user1_id = $1 OR m.user2_id = $1)
         AND m.expired_at IS NULL
         AND COALESCE(u.is_banned, false) = false
         AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1))
       ORDER BY last_message_at DESC NULLS LAST, m.matched_at DESC`,
      [userId, MATCH_TTL_HOURS],
    );
    res.json(matchesResult.rows);
  } catch (err) {
    console.error("GET MATCHES ERROR:", err);
    res.status(500).json({ error: "მონაცემების წამოღება ვერ მოხერხდა" });
  }
};

export const getChatMessages = async (req, res) => {
  try {
    const partnerId = toId(req.params.partnerId);
    if (!partnerId) return res.status(400).json({ error: "არასწორი მომხმარებელი" });

    const limit = Math.min(Math.max(parseInt(req.query.limit) || 200, 1), 500);
    const messages = await pool.query(
      `SELECT * FROM (
         SELECT * FROM messages
         WHERE (sender_id = $1 AND receiver_id = $2) OR (sender_id = $2 AND receiver_id = $1)
         ORDER BY created_at DESC, id DESC LIMIT $3
       ) t ORDER BY created_at ASC, id ASC`,
      [req.user.id, partnerId, limit],
    );
    res.json(messages.rows);
  } catch (err) {
    console.error("GET CHAT MESSAGES ERROR:", err);
    res.status(500).json({ error: "error" });
  }
};

export const sendMessage = async (req, res) => {
  try {
    const senderId = req.user.id;
    const receiverId = toId(req.body?.receiverId);
    const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";

    if (!receiverId || receiverId === senderId) {
      return res.status(400).json({ error: "არასწორი მიმღები" });
    }
    if (!content) {
      return res.status(400).json({ error: "შეტყობინება ცარიელია" });
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      return res.status(400).json({ error: "შეტყობინება ძალიან გრძელია" });
    }

    // ერთი მოთხოვნით: match არსებობს, ორივე მხარე აქტიურია და ბლოკი არ არის
    const matchResult = await pool.query(
      `SELECT m.id FROM matches m
       JOIN users r ON r.id = $2 AND COALESCE(r.is_banned,false) = false
       WHERE ((m.user1_id = $1 AND m.user2_id = $2) OR (m.user1_id = $2 AND m.user2_id = $1))
         AND m.expired_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM blocks b
           WHERE (b.blocker_id = $1 AND b.blocked_id = $2) OR (b.blocker_id = $2 AND b.blocked_id = $1)
         )
       LIMIT 1`,
      [senderId, receiverId],
    );

    if (matchResult.rows.length === 0) {
      return res.status(403).json({
        error: "ამ მომხმარებელთან შეტყობინების გაგზავნა შეუძლებელია.",
      });
    }

    const newMessage = await pool.query(
      "INSERT INTO messages (match_id, sender_id, receiver_id, text) VALUES ($1, $2, $3, $4) RETURNING *",
      [matchResult.rows[0].id, senderId, receiverId, content],
    );
    const message = newMessage.rows[0];

    emitToUser(receiverId, "new_message", message);
    emitToUser(senderId, "new_message", message);

    const senderRes = await pool.query("SELECT full_name, username FROM users WHERE id = $1", [senderId]);
    const senderName = senderRes.rows[0]?.full_name || senderRes.rows[0]?.username || "NiceWest";

    const formattedContent = content.length > 50 ? `${content.substring(0, 50)}...` : content;

    notifyUserT(
      receiverId,
      "chat_message",
      { name: senderName, text: formattedContent },
      {
        type: "chat_message",
        senderId,
      },
    );

    res.json(message);
  } catch (err) {
    console.error("SEND MESSAGE ERROR:", err);
    res.status(500).json({ error: "შეტყობინების გაგზავნა ვერ მოხერხდა" });
  }
};

export const markAsRead = async (req, res) => {
  try {
    const partnerId = toId(req.params.partnerId);
    if (!partnerId) return res.status(400).json({ error: "არასწორი მომხმარებელი" });

    await pool.query(
      "UPDATE messages SET is_read = TRUE WHERE sender_id = $1 AND receiver_id = $2 AND is_read = FALSE",
      [partnerId, req.user.id],
    );
    res.json({ success: true });
  } catch (err) {
    console.error("MARK AS READ ERROR:", err);
    res.status(500).json({ error: "error" });
  }
};

export const getUserProfile = async (req, res) => {
  try {
    const targetId = toId(req.query.userId);
    const myId = req.user.id;

    if (!targetId) {
      return res.status(400).json({ error: "userId პარამეტრი აუცილებელია" });
    }

    // ნებისმიერი პროფილი ხელმისაწვდომია მხოლოდ: საკუთარი, ადმინისტრატორისთვის,
    // match-ისთვის, ან მისთვის ვინც მე დამილაიქა/ვინც მე დავლაიქე
    if (targetId !== myId && !req.user.is_admin) {
      const access = await pool.query(
        `SELECT u.id FROM users u
         WHERE u.id = $2
           AND u.status = 'approved'
           AND COALESCE(u.is_banned,false) = false
           AND NOT EXISTS (
             SELECT 1 FROM blocks b
             WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1)
           )
           AND (
             EXISTS (SELECT 1 FROM matches m WHERE (m.user1_id = $1 AND m.user2_id = u.id) OR (m.user1_id = u.id AND m.user2_id = $1))
             OR EXISTS (SELECT 1 FROM likes l WHERE (l.from_user_id = $1 AND l.to_user_id = u.id) OR (l.from_user_id = u.id AND l.to_user_id = $1))
           )`,
        [myId, targetId],
      );
      if (access.rows.length === 0) {
        return res.status(403).json({ error: "პროფილი მიუწვდომელია" });
      }
    }

    const userResult = await pool.query(
      "SELECT id, username, full_name, bio, gender, age, interests FROM users WHERE id=$1",
      [targetId],
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: "მომხმარებელი ვერ მოიძებნა" });
    }

    const photosResult = await pool.query(
      "SELECT image_url, position, is_main FROM photos WHERE user_id=$1 ORDER BY position ASC",
      [targetId],
    );

    res.json({
      success: true,
      user: userResult.rows[0],
      photos: photosResult.rows,
    });
  } catch (err) {
    console.error("GET_USER_PROFILE ERROR:", err);
    res.status(500).json({ error: "შეცდომა მომხმარებლის პროფილის წამოღებისას" });
  }
};

export const reportUser = async (req, res) => {
  try {
    const reporterId = req.user.id;
    const reportedId = toId(req.body?.reportedUserId);
    const reason = cleanText(req.body?.reason, REPORT_REASON_MAX);
    const details = cleanText(req.body?.details, REPORT_DETAILS_MAX) || "";

    if (!reportedId || !reason) {
      return res.status(400).json({ error: "reportedUserId და reason აუცილებელია" });
    }
    if (reportedId === reporterId) {
      return res.status(400).json({ error: "საკუთარ თავზე რეპორტს ვერ გააგზავნით" });
    }

    const exists = await pool.query("SELECT 1 FROM users WHERE id = $1", [reportedId]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: "მომხმარებელი ვერ მოიძებნა" });
    }

    // იგივე წყვილზე 24 საათში ერთზე მეტი აქტიური რეპორტი არ იქმნება
    const dup = await pool.query(
      `SELECT 1 FROM reports
       WHERE reporter_id = $1 AND reported_id = $2
         AND created_at > NOW() - INTERVAL '24 hours'`,
      [reporterId, reportedId],
    );
    if (dup.rows.length === 0) {
      await pool.query("INSERT INTO reports (reporter_id, reported_id, reason, details) VALUES ($1, $2, $3, $4)", [
        reporterId,
        reportedId,
        reason,
        details,
      ]);
    }

    res.json({ success: true, message: "რეპორტი წარმატებით გაიგზავნა" });
  } catch (err) {
    console.error("REPORT USER ERROR:", err);
    res.status(500).json({ error: "რეპორტის გაგზავნა ვერ მოხერხდა" });
  }
};

export const blockUser = async (req, res) => {
  try {
    const blockerId = req.user.id;
    const blockedId = toId(req.body?.blockedUserId);

    if (!blockedId) {
      return res.status(400).json({ error: "blockedUserId აუცილებელია" });
    }
    if (blockerId === blockedId) {
      return res.status(400).json({ error: "საკუთარ თავს ვერ დაბლოკავთ" });
    }

    const exists = await pool.query("SELECT 1 FROM users WHERE id = $1", [blockedId]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: "მომხმარებელი ვერ მოიძებნა" });
    }

    await pool.query(
      "INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT (blocker_id, blocked_id) DO NOTHING",
      [blockerId, blockedId],
    );

    await pool.query(
      `DELETE FROM matches
       WHERE (user1_id = $1 AND user2_id = $2)
          OR (user1_id = $2 AND user2_id = $1)`,
      [blockerId, blockedId],
    );

    res.json({ success: true, message: "მომხმარებელი დაბლოკილია" });
  } catch (err) {
    console.error("BLOCK USER ERROR:", err);
    res.status(500).json({ error: "მომხმარებლის დაბლოკვა ვერ მოხერხდა" });
  }
};

// აპი აცნობებს სერვერს არჩეულ ენას, რომ push შეტყობინებები ამავე ენაზე გაიგზავნოს
export const setLanguage = async (req, res) => {
  try {
    const raw = String(req.body?.language || "").toLowerCase();
    const language = raw.startsWith("en") ? "en" : raw.startsWith("ka") ? "ka" : null;
    if (!language) return res.status(400).json({ error: "ენა არასწორია" });

    await pool.query("UPDATE users SET language = $1 WHERE id = $2", [language, req.user.id]);
    res.json({ success: true, language });
  } catch (err) {
    console.error("SET LANGUAGE ERROR:", err);
    res.status(500).json({ error: "ენის შენახვა ვერ მოხერხდა" });
  }
};

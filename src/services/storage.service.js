import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";

export const PHOTO_BUCKET = "profile-photos";

let client = null;

// service_role / secret key მხოლოდ სერვერზეა (Render env). აპში არასდროს უნდა მოხვდეს.
const getClient = () => {
  if (!client) {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      throw new Error(
        "SUPABASE_URL ან SUPABASE_SERVICE_ROLE_KEY არ არის დაყენებული",
      );
    }
    client = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return client;
};

// ერთჯერადი ატვირთვის ბილეთი კონკრეტულ ფაილზე: {userId}/{UUID}.{ext}
// სახელი სრულად შემთხვევითია (UUID v4, 122 ბიტი), ამიტომ ბმულის გამოცნობა შეუძლებელია.
// ფოტოს რიგი (index) ფაილის სახელზე არ არის დამოკიდებული: ის ბაზაში position ველშია.
export const createPhotoUploadTarget = async (userId, index, ext) => {
  const path = `${userId}/${crypto.randomUUID()}.${ext}`;
  const bucket = getClient().storage.from(PHOTO_BUCKET);

  const { data, error } = await bucket.createSignedUploadUrl(path);
  if (error) throw error;

  const { data: pub } = bucket.getPublicUrl(path);
  return { path: data.path, token: data.token, publicUrl: pub.publicUrl };
};

// ფოტოს URL უნდა იყოს ჩვენი bucket-ის და სწორედ ამ მომხმარებლის საქაღალდის
export const isOwnPhotoUrl = (value, userId) => {
  const base = process.env.SUPABASE_URL;
  if (!base || typeof value !== "string" || value.length > 1000) return false;
  const prefix = `${base.replace(/\/+$/, "")}/storage/v1/object/public/${PHOTO_BUCKET}/${userId}/`;
  return value.startsWith(prefix) && !value.includes("..");
};

const DELETED_FOLDER = "deleted";

// public URL -> ბაკეტის შიდა გზა ({userId}/{ფაილი}); სხვის ან უცხო URL-ს აბრუნებს null-ს
const pathFromPhotoUrl = (url, userId) => {
  const base = process.env.SUPABASE_URL;
  if (!base || typeof url !== "string") return null;
  const prefix = `${base.replace(/\/+$/, "")}/storage/v1/object/public/${PHOTO_BUCKET}/`;
  if (!url.startsWith(prefix)) return null;
  const path = decodeURIComponent(url.slice(prefix.length).split("?")[0]);
  if (path.includes("..") || !path.startsWith(`${userId}/`)) return null;
  return path;
};

// წაშლილი ფოტოების გადატანა: {userId}/{ფაილი} -> deleted/{userId}/{ფაილი}
// ფაილს არ ვშლით, მხოლოდ ვცვლით მისამართს. შეცდომა არასდროს აგდებს მოთხოვნას (best-effort).
export const moveUserPhotosToDeleted = async (userId, urls) => {
  try {
    const paths = [
      ...new Set(
        (urls || []).map((u) => pathFromPhotoUrl(u, userId)).filter(Boolean),
      ),
    ];
    if (paths.length === 0) return;
    const bucket = getClient().storage.from(PHOTO_BUCKET);
    for (const path of paths) {
      const { error } = await bucket.move(path, `${DELETED_FOLDER}/${path}`);
      if (error)
        console.error("MOVE PHOTO TO DELETED ERROR:", path, error.message);
    }
  } catch (err) {
    console.error("MOVE PHOTOS TO DELETED ERROR:", err);
  }
};

// უარყოფილი ფოტოების არქივი: ფაილს ვაკოპირებთ deleted/{userId}/rejected/{ფაილი}-ში,
// ორიგინალი კი თავის ადგილას რჩება, რომ მომხმარებელმა settings-ში თავისი "დრაფტი" დაინახოს.
// (როცა ფოტოს შეცვლის, updateProfile ორიგინალს ჩვეულებრივ deleted/-ში გადაიტანს.) best-effort.
export const archiveRejectedPhotos = async (userId, urls) => {
  try {
    const paths = [
      ...new Set(
        (urls || []).map((u) => pathFromPhotoUrl(u, userId)).filter(Boolean),
      ),
    ];
    if (paths.length === 0) return;
    const bucket = getClient().storage.from(PHOTO_BUCKET);
    for (const path of paths) {
      const file = path.split("/").pop();
      const target = `${DELETED_FOLDER}/${userId}/rejected/${Date.now()}_${file}`;
      const { error } = await bucket.copy(path, target);
      if (error)
        console.error("ARCHIVE REJECTED PHOTO ERROR:", path, error.message);
    }
  } catch (err) {
    console.error("ARCHIVE REJECTED PHOTOS ERROR:", err);
  }
};

// ძველი წაშლილი ფოტოების საბოლოო გასუფთავება: deleted/ საქაღალდეში (ქვესაქაღალდეებშიც)
// ყველა ფაილი, რომელიც days დღეზე ძველია, იშლება. best-effort.
export const purgeOldDeletedPhotos = async (days) => {
  try {
    const bucket = getClient().storage.from(PHOTO_BUCKET);
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    let removed = 0;

    const walk = async (prefix) => {
      let offset = 0;
      for (;;) {
        const { data, error } = await bucket.list(prefix, {
          limit: 100,
          offset,
        });
        if (error || !data || data.length === 0) return;
        const stale = [];
        for (const item of data) {
          const full = `${prefix}/${item.name}`;
          if (!item.id) {
            await walk(full); // საქაღალდეა
          } else {
            const t = new Date(
              item.created_at || item.updated_at || 0,
            ).getTime();
            if (t && t < cutoff) stale.push(full);
          }
        }
        if (stale.length > 0) {
          const { error: rmErr } = await bucket.remove(stale);
          if (rmErr) console.error("PURGE REMOVE ERROR:", rmErr.message);
          else removed += stale.length;
        }
        if (data.length < 100) return;
        offset += 100;
      }
    };

    await walk(DELETED_FOLDER);
    return removed;
  } catch (err) {
    console.error("PURGE DELETED PHOTOS ERROR:", err);
    return 0;
  }
};

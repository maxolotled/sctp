-- Secret Santa: a gift can be "changes" (Needs changes: handed in, but not
-- accepted yet). statusNote is the admin's reason, shown to the giver on their
-- reveal page. Only set while the status is "changes".
ALTER TABLE santaGifts ADD COLUMN statusNote TEXT;

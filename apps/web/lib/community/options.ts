export const COMMUNITY_URL = "https://app.openvpm.com/community";

export const activities = {
  exploring: "Exploring the software",
  building: "Building or contributing",
  piloting: "Piloting at a clinic",
  running: "Running a clinic",
} as const;

export type Activity = keyof typeof activities;

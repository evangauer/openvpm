export function careReminderSmsBody(data: {
  patientName: string;
  reminderTitle: string;
  dueDate: string;
  practicePhone?: string | null;
}) {
  const contact = data.practicePhone
    ? `Call ${data.practicePhone} with questions.`
    : "Contact us with questions.";
  return `Reminder for ${data.patientName}: ${data.reminderTitle}. Reminder date: ${data.dueDate}. ${contact}`;
}

export function careReminderEmailCopy(data: {
  clientName: string;
  patientName: string;
  reminderTitle: string;
  dueDate: string;
  practicePhone?: string | null;
}) {
  const greeting = `Hi ${data.clientName},`;
  const introduction = `This is a reminder from our veterinary team about ${data.patientName}.`;
  const contact = `Please contact us${data.practicePhone ? ` at ${data.practicePhone}` : ""} if you have questions or would like to schedule.`;
  return {
    greeting,
    introduction,
    contact,
    content: `${greeting}\n\n${introduction}\n\nReminder: ${data.reminderTitle}\nReminder date: ${data.dueDate}\n\n${contact}`,
  };
}

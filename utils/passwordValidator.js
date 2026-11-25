const Organization = require("../models/Organization");

async function validatePassword(password, organizationId) {
  const errors = [];

  if (!organizationId) {
    if (password.length < 6) errors.push("Password must be at least 6 characters");
    return errors;
  }

  try {
    const org = await Organization.findById(organizationId);
    if (!org) {
      if (password.length < 6) errors.push("Password must be at least 6 characters");
      return errors;
    }

    const minLen = org.passwordMinLength || 6;
    if (password.length < minLen) {
      errors.push(`Password must be at least ${minLen} characters`);
    }
    if (org.passwordRequireUppercase && !/[A-Z]/.test(password)) {
      errors.push("Password must contain at least one uppercase letter");
    }
    if (org.passwordRequireNumbers && !/[0-9]/.test(password)) {
      errors.push("Password must contain at least one number");
    }
    if (org.passwordRequireSpecialChars && !/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password)) {
      errors.push("Password must contain at least one special character");
    }
  } catch (e) {
    if (password.length < 6) errors.push("Password must be at least 6 characters");
  }

  return errors;
}

module.exports = { validatePassword };

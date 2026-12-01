import db from "../../models/index.js";
const { User } = db;

/**
 * Finds the CRM user handling a job.
 *
 * Uses order_handled_by_id (the real link) so a username rename can never
 * break the lookup. Falls back to the order_handled_by username only when the
 * id is missing (e.g. a plain object built without it).
 *
 * @param {object} job - JobCard instance or plain object.
 * @param {object} [options] - Extra Sequelize options (transaction, attributes...).
 * @returns {Promise<object|null>}
 */
export const findHandlingCrm = async (job, options = {}) => {
  if (job?.order_handled_by_id) {
    return User.findByPk(job.order_handled_by_id, options);
  }
  if (job?.order_handled_by) {
    return User.findOne({ 
        where: { 
            username: job.order_handled_by
        }, ...options 
    });
  }
  return null;
};

/**
 * Resolves a username chosen in the "Order Handled By" field to an active
 * CRM user. Returns null when the name is not an active CRM user.
 *
 * @param {string} username
 * @param {object} [options] - Extra Sequelize options (transaction...).
 * @returns {Promise<object|null>}
 */
export const findActiveCrmByUsername = async (username, options = {}) => {
  if (!username || typeof username !== "string") return null;
  return User.findOne({
    where: { 
        username: username.trim(), 
        department: "CRM", 
        isActive: true 
    },
    ...options,
  });
};
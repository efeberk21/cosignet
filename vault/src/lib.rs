//! Cosignet allowance vault.
//!
//! The owner keeps the agent's money here instead of in the agent's account. The vault refills the
//! agent's account (the "float") up to one period's budget, and never sends it more than that budget
//! per period. So even if the agent's key leaks, the chain bounds the loss to the float plus the rest
//! of the current period's allowance, until the owner freezes the vault or withdraws.
//!
//! `refill` is permissionless: whoever calls it pays the transaction fee, but the CCD only ever go to
//! the agent account, and the contract itself computes how much (top up to `per_period`, within the
//! period's remaining allowance). Calling it more often can't move more money.
#![cfg_attr(not(test), no_std)]
use concordium_std::*;

/// Owner-set limits. Periods are epoch-aligned windows of `period_seconds` (86400 = UTC days),
/// the same rule as the Cosignet mandate's `limits.perPeriod` / `periodSeconds`.
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct Limits {
    pub per_period: Amount,
    pub period_seconds: u64,
    pub expires: Timestamp,
}

#[derive(Serialize, SchemaType, Clone, Debug)]
pub struct InitParams {
    pub agent: AccountAddress,
    pub limits: Limits,
}

#[derive(Serialize, Clone, Debug)]
pub struct State {
    owner: AccountAddress,
    agent: AccountAddress,
    limits: Limits,
    frozen: bool,
    period_index: u64,
    sent_in_period: Amount,
}

#[derive(Debug, PartialEq, Eq, Reject, Serialize, SchemaType)]
pub enum Error {
    #[from(ParseError)]
    ParseParams,
    OnlyOwner,
    Frozen,
    Expired,
    InvalidLimits,
    NothingToRefill,
    InsufficientFunds,
    TransferFailed,
    BalanceQueryFailed,
}

type R<T> = Result<T, Error>;

#[derive(Serialize, SchemaType, Debug, PartialEq, Eq)]
pub enum Event {
    Refilled { amount: Amount, agent_balance_before: Amount },
    Frozen { frozen: bool },
    LimitsSet { limits: Limits },
    Withdrawn { amount: Amount },
}

fn valid(l: &Limits) -> bool { l.period_seconds > 0 && l.per_period > Amount::zero() }

fn period_of(now: Timestamp, period_seconds: u64) -> u64 { now.timestamp_millis() / 1000 / period_seconds }

impl State {
    /// What has been sent in the period containing `now` (0 once a new period started).
    fn sent_now(&self, now: Timestamp) -> Amount {
        if period_of(now, self.limits.period_seconds) == self.period_index { self.sent_in_period } else { Amount::zero() }
    }
}

#[init(contract = "cosignet_vault", parameter = "InitParams", payable, event = "Event", error = "Error")]
fn init(ctx: &InitContext, _state_builder: &mut StateBuilder, _amount: Amount) -> InitResult<State> {
    let p: InitParams = ctx.parameter_cursor().get()?;
    ensure!(valid(&p.limits), Error::InvalidLimits.into());
    Ok(State { owner: ctx.init_origin(), agent: p.agent, limits: p.limits, frozen: false, period_index: 0, sent_in_period: Amount::zero() })
}

/// Anyone can add funds (normally the owner).
#[receive(contract = "cosignet_vault", name = "deposit", payable)]
fn deposit(_ctx: &ReceiveContext, _host: &Host<State>, _amount: Amount) -> R<()> { Ok(()) }

/// Top the agent's account up to `per_period`, within this period's remaining allowance.
/// Permissionless: the caller pays the fee, the money only goes to the agent.
#[receive(contract = "cosignet_vault", name = "refill", mutable, enable_logger, error = "Error")]
fn refill(ctx: &impl HasReceiveContext, host: &mut impl HasHost<State>, logger: &mut impl HasLogger) -> R<Amount> {
    let now = ctx.metadata().slot_time();
    let (agent, limits, frozen, sent) = { let s = host.state(); (s.agent, s.limits, s.frozen, s.sent_now(now)) };
    ensure!(!frozen, Error::Frozen);
    ensure!(now < limits.expires, Error::Expired);
    let before = host.account_balance(agent).map_err(|_| Error::BalanceQueryFailed)?.available();
    let want = if before < limits.per_period { limits.per_period - before } else { Amount::zero() };
    let room = if sent < limits.per_period { limits.per_period - sent } else { Amount::zero() };
    let amount = want.min(room).min(host.self_balance());
    ensure!(amount > Amount::zero(), if room == Amount::zero() || want == Amount::zero() { Error::NothingToRefill } else { Error::InsufficientFunds });
    host.invoke_transfer(&agent, amount).map_err(|_| Error::TransferFailed)?;
    let s = host.state_mut();
    s.period_index = period_of(now, limits.period_seconds);
    s.sent_in_period = sent + amount;
    logger.log(&Event::Refilled { amount, agent_balance_before: before }).ok();
    Ok(amount)
}

fn only_owner(ctx: &impl HasReceiveContext, s: &State) -> R<()> {
    ensure!(ctx.sender().matches_account(&s.owner), Error::OnlyOwner);
    Ok(())
}

/// Owner's kill switch for the money: no refills while frozen.
#[receive(contract = "cosignet_vault", name = "setFrozen", parameter = "bool", mutable, enable_logger, error = "Error")]
fn set_frozen(ctx: &impl HasReceiveContext, host: &mut impl HasHost<State>, logger: &mut impl HasLogger) -> R<()> {
    only_owner(ctx, host.state())?;
    let frozen: bool = ctx.parameter_cursor().get()?;
    host.state_mut().frozen = frozen;
    logger.log(&Event::Frozen { frozen }).ok();
    Ok(())
}

#[receive(contract = "cosignet_vault", name = "setLimits", parameter = "Limits", mutable, enable_logger, error = "Error")]
fn set_limits(ctx: &impl HasReceiveContext, host: &mut impl HasHost<State>, logger: &mut impl HasLogger) -> R<()> {
    only_owner(ctx, host.state())?;
    let limits: Limits = ctx.parameter_cursor().get()?;
    ensure!(valid(&limits), Error::InvalidLimits);
    host.state_mut().limits = limits; // what was already sent this period still counts
    logger.log(&Event::LimitsSet { limits }).ok();
    Ok(())
}

/// Owner takes money back.
#[receive(contract = "cosignet_vault", name = "withdraw", parameter = "Amount", mutable, enable_logger, error = "Error")]
fn withdraw(ctx: &impl HasReceiveContext, host: &mut impl HasHost<State>, logger: &mut impl HasLogger) -> R<()> {
    only_owner(ctx, host.state())?;
    let amount: Amount = ctx.parameter_cursor().get()?;
    ensure!(amount <= host.self_balance(), Error::InsufficientFunds);
    let owner = host.state().owner;
    host.invoke_transfer(&owner, amount).map_err(|_| Error::TransferFailed)?;
    logger.log(&Event::Withdrawn { amount }).ok();
    Ok(())
}

#[derive(Serialize, SchemaType, Debug, PartialEq, Eq)]
pub struct View {
    pub owner: AccountAddress,
    pub agent: AccountAddress,
    pub limits: Limits,
    pub frozen: bool,
    pub balance: Amount,
    pub sent_this_period: Amount,
}

#[receive(contract = "cosignet_vault", name = "view", return_value = "View")]
fn view(ctx: &impl HasReceiveContext, host: &impl HasHost<State>) -> ReceiveResult<View> {
    let s = host.state();
    Ok(View { owner: s.owner, agent: s.agent, limits: s.limits, frozen: s.frozen, balance: host.self_balance(), sent_this_period: s.sent_now(ctx.metadata().slot_time()) })
}

// Tests: tests/vault.rs runs the compiled module on a simulated chain (concordium-smart-contract-testing).

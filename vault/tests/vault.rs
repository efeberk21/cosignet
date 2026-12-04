//! Runs the compiled vault (dist/module.wasm.v1, from `cargo concordium build`) on a simulated chain.
use concordium_smart_contract_testing::*;
use cosignet_vault::{Error, InitParams, Limits, View};

const OWNER: AccountAddress = AccountAddress([1; 32]);
const AGENT: AccountAddress = AccountAddress([2; 32]);
const OTHER: AccountAddress = AccountAddress([3; 32]);
const DAY: u64 = 86_400;
const ENERGY: Energy = Energy { energy: 50_000 };

fn ccd(n: u64) -> Amount { Amount::from_ccd(n) }
fn day(n: u64) -> Timestamp { Timestamp::from_timestamp_millis(n * DAY * 1000) }

fn setup(agent_ccd: u64, deposit_ccd: u64) -> (Chain, ContractAddress) {
    let mut chain = Chain::new_with_time(day(10));
    chain.create_account(Account::new(OWNER, ccd(10_000)));
    chain.create_account(Account::new(AGENT, ccd(agent_ccd)));
    chain.create_account(Account::new(OTHER, ccd(10_000)));
    let module = module_load_v1("dist/module.wasm.v1").expect("run `cargo concordium build` first");
    let dep = chain.module_deploy_v1(Signer::with_one_key(), OWNER, module).expect("deploy");
    let params = InitParams { agent: AGENT, limits: Limits { per_period: ccd(10), period_seconds: DAY, expires: day(100) } };
    let init = chain
        .contract_init(Signer::with_one_key(), OWNER, ENERGY, InitContractPayload {
            amount: ccd(deposit_ccd),
            mod_ref: dep.module_reference,
            init_name: OwnedContractName::new_unchecked("init_cosignet_vault".into()),
            param: OwnedParameter::from_serial(&params).unwrap(),
        })
        .expect("init");
    (chain, init.contract_address)
}

fn call(chain: &mut Chain, who: AccountAddress, c: ContractAddress, name: &str, param: OwnedParameter) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    chain.contract_update(Signer::with_one_key(), who, Address::Account(who), ENERGY, UpdateContractPayload {
        amount: Amount::zero(),
        address: c,
        receive_name: OwnedReceiveName::new_unchecked(format!("cosignet_vault.{name}")),
        message: param,
    })
}

fn refill(chain: &mut Chain, who: AccountAddress, c: ContractAddress) -> Result<Amount, Error> {
    match call(chain, who, c, "refill", OwnedParameter::empty()) {
        Ok(s) => Ok(s.account_transfers().filter(|t| t.2 == AGENT).map(|t| t.1).sum()),
        Err(e) => Err(from_bytes(e.return_value().expect("reject has a return value")).expect("vault error")),
    }
}

fn view(chain: &Chain, c: ContractAddress) -> View {
    let r = chain
        .contract_invoke(OWNER, Address::Account(OWNER), ENERGY, UpdateContractPayload {
            amount: Amount::zero(), address: c, receive_name: OwnedReceiveName::new_unchecked("cosignet_vault.view".into()), message: OwnedParameter::empty(),
        })
        .expect("view");
    from_bytes(&r.return_value).unwrap()
}

#[test]
fn anyone_can_refill_but_only_up_to_one_period_into_the_agent() {
    let (mut chain, c) = setup(3, 100);
    assert_eq!(refill(&mut chain, OTHER, c), Ok(ccd(7))); // 3 → 10
    assert_eq!(chain.account_balance_available(AGENT), Some(ccd(10)));
    assert_eq!(refill(&mut chain, OTHER, c), Err(Error::NothingToRefill)); // already full
    let v = view(&chain, c);
    assert_eq!((v.balance, v.sent_this_period), (ccd(93), ccd(7)));
}

#[test]
fn never_more_than_per_period_per_period() {
    let (mut chain, c) = setup(0, 100);
    assert_eq!(refill(&mut chain, OTHER, c), Ok(ccd(10)));
    // The agent calls refill itself and pays the fee, so its balance drops below 10: still nothing this period.
    assert_eq!(refill(&mut chain, AGENT, c), Err(Error::NothingToRefill));
    // Next UTC day the allowance is back (only the top-up is sent).
    chain.tick_block_time(Duration::from_days(1)).unwrap();
    let topped = refill(&mut chain, OTHER, c).expect("next day");
    assert!(topped > Amount::zero() && topped <= ccd(10));
    assert_eq!(chain.account_balance_available(AGENT), Some(ccd(10)));
}

#[test]
fn frozen_expired_and_empty_refuse() {
    let (mut chain, c) = setup(0, 100);
    call(&mut chain, OWNER, c, "setFrozen", OwnedParameter::from_serial(&true).unwrap()).expect("owner freezes");
    assert_eq!(refill(&mut chain, OTHER, c), Err(Error::Frozen));
    call(&mut chain, OWNER, c, "setFrozen", OwnedParameter::from_serial(&false).unwrap()).expect("owner unfreezes");
    chain.tick_block_time(Duration::from_days(90)).unwrap();
    assert_eq!(refill(&mut chain, OTHER, c), Err(Error::Expired));

    let (mut chain, c) = setup(0, 0);
    assert_eq!(refill(&mut chain, OTHER, c), Err(Error::InsufficientFunds));
}

#[test]
fn only_the_owner_controls_the_vault() {
    let (mut chain, c) = setup(50, 100); // the agent can pay fees: its calls reach the contract and are refused there
    let reject = |r: Result<ContractInvokeSuccess, ContractInvokeError>| -> Error { from_bytes(r.unwrap_err().return_value().unwrap()).unwrap() };
    assert_eq!(reject(call(&mut chain, AGENT, c, "setFrozen", OwnedParameter::from_serial(&true).unwrap())), Error::OnlyOwner);
    assert_eq!(reject(call(&mut chain, AGENT, c, "withdraw", OwnedParameter::from_serial(&ccd(1)).unwrap())), Error::OnlyOwner);
    let raised = Limits { per_period: ccd(1000), period_seconds: DAY, expires: day(100) };
    assert_eq!(reject(call(&mut chain, AGENT, c, "setLimits", OwnedParameter::from_serial(&raised).unwrap())), Error::OnlyOwner);

    let before = chain.account_balance_available(OWNER).unwrap();
    let w = call(&mut chain, OWNER, c, "withdraw", OwnedParameter::from_serial(&ccd(40)).unwrap()).expect("owner withdraws");
    assert!(w.account_transfers().any(|t| t.1 == ccd(40) && t.2 == OWNER));
    assert!(chain.account_balance_available(OWNER).unwrap() > before);
    assert_eq!(view(&chain, c).balance, ccd(60));
}

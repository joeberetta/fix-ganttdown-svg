# Orbital 4.2

## discovery
- [x] 10. requirements | @ana | 2026-09-21 to 2026-09-23
- [ ] 20. data model draft and review with stakeholders | @ana | 2026-09-24 to 2026-09-25 | depends: 10

## backend
- [ ] 100. schema migration | @bo | 2026-09-28 to 2026-10-01 | depends: 20
- [ ] 110. auth service | @bo | 2026-10-02 to 2026-10-07 | depends: 100
- [ ] 120. deploy | @bo | 2026-10-08 to 2026-10-08 | depends: 110
- [ ] 130. api reference docs | @bo | 2026-10-05 to 2026-10-09

## frontend
- [ ] 200. component library | @chen | 2026-09-28 to 2026-10-01 | depends: 20
- [ ] 210. checkout screen | @chen | 2026-10-08 to 2026-10-13 | depends: 200, 110
- [ ] 220. release build | @chen | 2026-10-14 to 2026-10-14 | depends: 210

## infra
- [ ] 300. staging environment | @dev | 2026-09-22 to 2026-09-23
- [ ] 310. ci pipeline | @dev | 2026-09-24 to 2026-09-24 | depends: 300
- [ ] 320. monitoring | @dev | 2026-09-25 to 2026-09-29 | depends: 310

## qa
- [ ] 400. test plan | @eli | 2026-09-28 to 2026-09-29 | depends: 20
- [ ] 410. regression suite for the checkout flow | @eli | 2026-10-14 to 2026-10-19 | depends: 210, 120
- [ ] 420. release sign-off | @eli | 2026-10-20 to 2026-10-21 | depends: 410
